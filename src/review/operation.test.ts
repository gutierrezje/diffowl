import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { z } from "zod";
import { analyzeSource } from "./ast/index.js";
import type { ReviewContext } from "./context.js";
import { renderReviewContextDocument } from "./context-render.js";
import { captureReviewOperation, computeReviewContextManifestSha256 } from "./operation.js";

describe("captureReviewOperation", () => {
  it("keeps capped source diagnostics readable by v1 readers and combines their counts", async () => {
    const source = Array.from(
      { length: 35 },
      (_, index) => `export function f${index}() { return ${index}; }`,
    ).join("\n");
    const analysis = await analyzeSource(
      "api.ts",
      source,
      Array.from({ length: 35 }, (_, i) => i + 1),
    );
    expect(analysis.degradations).toEqual(
      expect.arrayContaining([
        { code: "file-outline-truncated", count: 5 },
        { code: "ast-symbol-omitted", count: 15 },
      ]),
    );

    const reviewContext = { ...context(), degradations: analysis.degradations };
    const operation = captureReviewOperation({
      snapshot: snapshot(),
      context: reviewContext,
      renderedContext: {
        text: "rendered local context",
        degradations: [
          { code: "render-file-truncated", count: 2 },
          { code: "render-ast-symbol-omitted", count: 3 },
        ],
      },
    });
    // The prior release validates every stored code against this closed enum.
    const previousCodes = z.enum([
      "ast-parser-unavailable",
      "typescript-ast-unavailable",
      "changed-file-unavailable",
      "changed-file-truncated",
      "ast-symbol-truncated",
      "diff-output-truncated",
      "impact-index-unavailable",
      "impact-index-timeout",
      "impact-index-invalid-blob",
      "impact-index-failed",
      "impact-index-module-skipped",
      "impact-index-results-truncated",
      "render-ast-symbol-omitted",
      "render-ast-symbol-truncated",
      "render-diff-truncated",
      "render-diff-missing",
      "render-reference-excerpt-omitted",
      "render-file-truncated",
      "related-file-truncated",
    ]);
    for (const degradation of operation.contextManifest.degradationCounts) {
      expect(previousCodes.safeParse(degradation.code).success).toBe(true);
    }
    expect(operation.contextManifest.degradationCounts).toEqual([
      { code: "render-ast-symbol-omitted", count: 18 },
      { code: "render-file-truncated", count: 7 },
    ]);
  });

  it("preserves hashes of previously stored manifests with the newer codes", () => {
    const operation = captureReviewOperation({
      snapshot: snapshot(),
      context: context(),
      renderedContext: { text: "rendered local context", degradations: [] },
    });
    const stored = {
      ...operation.contextManifest,
      degradationCounts: [
        { code: "ast-symbol-omitted" as const, count: 3 },
        { code: "file-outline-truncated" as const, count: 2 },
      ],
    };
    const originalHash = createHash("sha256").update(JSON.stringify(stored)).digest("hex");
    expect(computeReviewContextManifestSha256(stored)).toBe(originalHash);
  });

  it("captures deterministic input and context identity independently of operation metadata", () => {
    const input = {
      snapshot: snapshot(),
      context: context(),
      renderedContext: { text: "rendered local context", degradations: [] },
    };

    const first = captureReviewOperation({
      ...input,
      id: "op_first",
      createdAt: "2026-08-24T10:00:00.000Z",
    });
    const second = captureReviewOperation({
      ...input,
      id: "op_second",
      createdAt: "2026-08-24T11:00:00.000Z",
    });

    expect(first).toMatchObject({
      id: "op_first",
      targetRef: "origin/main",
      input: {
        targetKind: "base",
        baseCommit: "base-tip",
        mergeBaseCommit: "merge-base",
        headCommit: "reviewed-head",
      },
      contextManifest: {
        schemaVersion: 1,
        depth: "default",
        changedFileCount: 1,
        skippedFileCount: 0,
        relatedFileCount: 0,
        referenceCount: 0,
        degradationCounts: [
          { code: "ast-parser-unavailable", count: 1 },
          { code: "changed-file-truncated", count: 2 },
        ],
      },
    });
    expect(first.input.diffHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.contextManifest.renderedContextSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first.contextManifestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(second.input).toEqual(first.input);
    expect(second.contextManifest).toEqual(first.contextManifest);
    expect(second.contextManifestSha256).toBe(first.contextManifestSha256);
  });

  it("changes the manifest identity when the rendered reviewer context changes", () => {
    const shared = {
      snapshot: snapshot(),
      context: context(),
      id: "op_context",
      createdAt: "2026-08-24T10:00:00.000Z",
    };

    const first = captureReviewOperation({
      ...shared,
      renderedContext: { text: "context one", degradations: [] },
    });
    const second = captureReviewOperation({
      ...shared,
      renderedContext: { text: "context two", degradations: [] },
    });

    expect(second.input).toEqual(first.input);
    expect(second.contextManifest.renderedContextSha256).not.toBe(
      first.contextManifest.renderedContextSha256,
    );
    expect(second.contextManifestSha256).not.toBe(first.contextManifestSha256);
  });

  it("captures the parent used for a commit comparison", () => {
    const selectedSnapshot = {
      ...snapshot(),
      target: { kind: "commit", ref: "merge-head" } as const,
      baseCommit: "first-parent",
      mergeBaseCommit: null,
      targetCommit: "merge-head",
    };
    const reviewContext = {
      ...context(),
      target: selectedSnapshot.target,
    };

    const operation = captureReviewOperation({
      snapshot: selectedSnapshot,
      context: reviewContext,
      renderedContext: { text: "rendered local context", degradations: [] },
    });

    expect(operation.input).toMatchObject({
      targetKind: "commit",
      baseCommit: "first-parent",
      mergeBaseCommit: null,
      headCommit: "merge-head",
    });
  });

  it("records every render-time truncation in the captured context manifest", () => {
    const reviewContext = context();
    reviewContext.depth = "shallow";
    reviewContext.diff.raw = ["diff --git a/src/app.ts b/src/app.ts", "+".repeat(50_000)].join(
      "\n",
    );
    reviewContext.changedFiles[0]!.astSymbols = Array.from({ length: 7 }, (_, index) => ({
      name: `symbol${index}`,
      kind: "function",
      startLine: index + 1,
      endLine: index + 1,
      text: "x".repeat(5_000),
      truncated: false,
    }));
    reviewContext.changedFiles[0]!.content = {
      status: "loaded",
      text: "y".repeat(5_000),
      truncated: false,
      render: "full",
    };
    const renderedContext = renderReviewContextDocument(reviewContext);

    const operation = captureReviewOperation({
      snapshot: { ...snapshot(), diff: reviewContext.diff },
      context: reviewContext,
      renderedContext,
    });

    expect(operation.contextManifest.degradationCounts).toEqual(
      expect.arrayContaining([
        { code: "render-ast-symbol-omitted", count: 2 },
        { code: "render-ast-symbol-truncated", count: 5 },
        { code: "render-diff-truncated", count: 1 },
        { code: "render-file-truncated", count: 1 },
      ]),
    );
  });
});

function snapshot() {
  return {
    root: "/repo",
    target: { kind: "base", ref: "origin/main" } as const,
    baseCommit: "base-tip",
    mergeBaseCommit: "merge-base",
    targetCommit: "reviewed-head",
    diff: {
      files: [{ path: "src/app.ts", additions: 4, deletions: 1, status: "modified" as const }],
      raw: "diff --git a/src/app.ts b/src/app.ts",
      summary: "",
    },
    source: {
      kind: "worktree" as const,
      async read() {
        return { status: "skipped" as const, reason: "unused" };
      },
      async readStart() {
        return undefined;
      },
      async *readModules() {},
      async listModules() {
        return new Map();
      },
    },
  };
}

function context(): ReviewContext {
  const captured = snapshot();
  return {
    target: captured.target,
    depth: "default",
    diff: captured.diff,
    changedFiles: [
      {
        file: captured.diff.files[0]!,
        imports: [],
        symbols: [],
        changedLines: [1],
        astSymbols: [],
        content: {
          status: "loaded",
          text: "export const value = 1;",
          truncated: false,
          render: "full",
        },
      },
    ],
    skippedFiles: [],
    relatedFiles: [],
    references: [],
    diagnostics: ["Human-readable diagnostics remain separate."],
    degradations: [
      { code: "changed-file-truncated", count: 1 },
      { code: "ast-parser-unavailable", count: 1 },
      { code: "changed-file-truncated", count: 1 },
    ],
  };
}
