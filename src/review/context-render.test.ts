import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { getCommitDiff } from "../git/diff.js";
import { renderReviewContextDocument, type ReviewContext } from "./context.js";
import { blockingContextDegradations } from "./coverage.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.length = 0;
});

describe("renderReviewContextDocument diff budget", () => {
  it("marks selected files without a patch as incomplete review input", () => {
    const context = budgetContext();
    context.changedFiles[0]!.file.path = "src/missing.ts";

    const rendered = renderReviewContextDocument(context);

    expect(rendered.degradations).toContainEqual({ code: "render-diff-missing", count: 1 });
    expect(blockingContextDegradations(rendered.degradations)).toContainEqual({
      code: "render-diff-missing",
      count: 1,
    });
  });

  it("keeps complete real Git hunks when the diff is above 40K and below 80K", async () => {
    const { diff, rendered, tailMarker } = await renderCommitDiff(600);

    expect(diff.raw.length).toBeGreaterThan(40_000);
    expect(diff.raw.length).toBeLessThan(80_000);
    expect(rendered.degradations).not.toContainEqual({ code: "render-diff-truncated", count: 1 });
    expect(rendered.text).toContain(tailMarker);
    expect(rendered.text).toContain(diff.raw.slice(diff.raw.indexOf("diff --git")).trimEnd());
  });

  it("keeps the complete collected diff beyond the former 80K rendering limit", async () => {
    const { diff, rendered, tailMarker } = await renderCommitDiff(900);

    expect(diff.raw.length).toBeGreaterThan(80_000);
    expect(rendered.degradations).not.toContainEqual({ code: "render-diff-truncated", count: 1 });
    expect(rendered.text).toContain(tailMarker);
    expect(rendered.text).toContain(diff.raw.slice(diff.raw.indexOf("diff --git")).trimEnd());
  });
});

describe("renderReviewContextDocument input budget", () => {
  it("omits related test files before larger excerpts of other kinds", () => {
    const context = budgetContext();
    const complete = renderReviewContextDocument(context).text;

    const rendered = renderReviewContextDocument(context, { maxChars: complete.length - 1_000 });

    expect(rendered.text.length).toBeLessThanOrEqual(complete.length - 1_000);
    expect(rendered.text).not.toContain("BIG_RELATED");
    expect(rendered.text).toContain("_Related file omitted to fit the review input budget._");
    for (const kept of ["SMALL_RELATED", "FILE_COPY", "SYMBOL_BODY", "DIFF_TAIL", "REF_SNIPPET"]) {
      expect(rendered.text).toContain(kept);
    }
    expect(rendered.degradations).toEqual([{ code: "related-file-truncated", count: 1 }]);
  });

  it("never drops the diff or reference locations, only accepted supplemental excerpts", () => {
    const context = budgetContext();

    const rendered = renderReviewContextDocument(context, { maxChars: 1 });

    expect(rendered.text).toContain(context.diff.raw);
    expect(rendered.text).toContain("- src/b.ts:1: named a (Terms: a)");
    for (const omitted of [
      "BIG_RELATED",
      "SMALL_RELATED",
      "FILE_COPY",
      "SYMBOL_BODY",
      "REF_SNIPPET",
    ]) {
      expect(rendered.text).not.toContain(omitted);
    }
    expect(rendered.text).toContain("_Reference excerpt omitted to fit the review input budget._");
    expect(rendered.degradations).toEqual(
      expect.arrayContaining([
        { code: "related-file-truncated", count: 1 },
        { code: "render-file-truncated", count: 1 },
        { code: "render-ast-symbol-omitted", count: 1 },
        { code: "render-reference-excerpt-omitted", count: 1 },
      ]),
    );
    expect(blockingContextDegradations(rendered.degradations)).toEqual([]);
  });

  it("drops large import and symbol summaries before they displace required evidence", () => {
    const context = budgetContext();
    const file = context.changedFiles[0]!;
    file.imports = Array.from(
      { length: 30 },
      (_, i) => `import {\n  ${"a".repeat(400)}${i}\n} from "./items";`,
    );
    file.symbols = ["LongName".repeat(500)];
    const rendered = renderReviewContextDocument(context, { maxChars: 3_000 });

    expect(rendered.text.length).toBeLessThanOrEqual(3_000);
    expect(rendered.text).toContain("DIFF_TAIL");
    expect(rendered.text).toContain("src/b.ts:1: named a");
    expect(rendered.text).not.toContain("LongName");
    expect(rendered.text).not.toContain("./items");
    expect(blockingContextDegradations(rendered.degradations)).toEqual([]);
  });

  it("keeps a full copy that is the only view of a change without hunks", () => {
    const context = budgetContext();
    context.diff.raw =
      "diff --git a/src/a.ts b/src/a.ts\nindex 1111111..2222222 100644\nBinary files a/src/a.ts and b/src/a.ts differ\n";
    const rendered = renderReviewContextDocument(context, { maxChars: 1 });

    expect(rendered.text).toContain("FILE_COPY");
    expect(rendered.text).not.toContain("BIG_RELATED");
  });

  it("omits nothing without a budget", () => {
    const rendered = renderReviewContextDocument(budgetContext());

    expect(rendered.degradations).toEqual([]);
    expect(rendered.text).toContain("BIG_RELATED");
    expect(rendered.text).toContain("REF_SNIPPET");
  });
});

function budgetContext(): ReviewContext {
  const raw = `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+${"d".repeat(2_000)}DIFF_TAIL`;
  return {
    target: { kind: "commit", ref: "HEAD" },
    depth: "default",
    diff: {
      files: [{ path: "src/a.ts", status: "modified", additions: 1, deletions: 1 }],
      raw,
      summary: "src/a.ts | 2 +-",
    },
    changedFiles: [
      {
        file: { path: "src/a.ts", status: "modified", additions: 1, deletions: 1 },
        imports: [],
        symbols: [],
        changedLines: [1],
        astSymbols: [
          {
            name: "a",
            kind: "function",
            startLine: 1,
            endLine: 1,
            text: "SYMBOL_BODY".padEnd(1_000, "s"),
            truncated: false,
          },
        ],
        content: {
          status: "loaded",
          text: "FILE_COPY".padEnd(3_000, "f"),
          truncated: false,
          render: "full",
        },
      },
    ],
    skippedFiles: [],
    relatedFiles: [
      {
        path: "src/small.test.ts",
        reason: "test",
        content: "SMALL_RELATED".padEnd(500, "r"),
        truncated: false,
      },
      {
        path: "src/big.test.ts",
        reason: "test",
        content: "BIG_RELATED".padEnd(4_000, "r"),
        truncated: false,
      },
    ],
    references: [
      {
        term: "a",
        matches: [
          {
            path: "src/b.ts",
            line: 1,
            text: "named a",
            snippet: "REF_SNIPPET".padEnd(5_000, "x"),
          },
        ],
      },
    ],
    diagnostics: [],
    degradations: [],
  };
}

it("renders each reference location once with all terms, bindings, and excerpts", () => {
  const snippet = "1: import main, { extra } from './shared.js';";
  const context: ReviewContext = {
    target: { kind: "commit", ref: "HEAD" },
    depth: "default",
    diff: { files: [], raw: "", summary: "" },
    changedFiles: [],
    skippedFiles: [],
    relatedFiles: [],
    diagnostics: [],
    degradations: [],
    references: [
      {
        term: "shared",
        matches: [
          { path: "consumer.ts", line: 1, text: "default main", snippet },
          { path: "consumer.ts", line: 1, text: "named extra" },
          { path: "consumer.ts", line: 2, text: "namespace other" },
        ],
      },
      {
        term: "extra",
        matches: [
          { path: "consumer.ts", line: 1, text: "named extra", snippet },
          { path: "second.ts", line: 1, text: "named extra" },
        ],
      },
    ],
  };

  const rendered = renderReviewContextDocument(context).text;
  expect(rendered.match(/- consumer\.ts:1:/g)).toHaveLength(1);
  expect(rendered).toContain("Terms: shared, extra");
  expect(rendered).toContain("default main");
  expect(rendered).toContain("named extra");
  expect(rendered).toContain("- consumer.ts:2:");
  expect(rendered).toContain("- second.ts:1:");
  expect(rendered.split(snippet)).toHaveLength(2);
  expect(renderReviewContextDocument(context, { depth: "shallow" }).text).not.toContain(
    "### Import references",
  );
});

async function renderCommitDiff(lineCount: number) {
  const root = await mkdtemp(join(tmpdir(), "diffowl-context-render-"));
  tempDirs.push(root);
  await execa("git", ["init", "--quiet"], { cwd: root });
  await execa("git", ["config", "user.name", "DiffOwl Test"], { cwd: root });
  await execa("git", ["config", "user.email", "diffowl@example.test"], { cwd: root });

  const filePath = join(root, "large-input.txt");
  const before = Array.from(
    { length: lineCount },
    (_, index) => `before-${String(index).padStart(4, "0")}-${"x".repeat(40)}`,
  ).join("\n");
  const tailMarker = "TAIL_SENTINEL";
  const after = Array.from({ length: lineCount }, (_, index) => {
    const label = index === lineCount - 1 ? tailMarker : `after-${String(index).padStart(4, "0")}`;
    return `${label}-${"y".repeat(40 - label.length)}`;
  }).join("\n");
  await writeFile(filePath, `${before}\n`, "utf-8");
  await execa("git", ["add", filePath], { cwd: root });
  await execa("git", ["-c", "commit.gpgsign=false", "commit", "-m", "base"], { cwd: root });
  await writeFile(filePath, `${after}\n`, "utf-8");
  await execa("git", ["add", filePath], { cwd: root });
  await execa("git", ["-c", "commit.gpgsign=false", "commit", "-m", "large diff"], {
    cwd: root,
  });

  const diff = await getCommitDiff("HEAD", root);
  expect(diff.files).toHaveLength(1);
  const file = diff.files[0]!;
  const context: ReviewContext = {
    target: { kind: "commit", ref: "HEAD" },
    depth: "default",
    diff,
    changedFiles: [
      {
        file,
        imports: [],
        symbols: [],
        changedLines: [],
        astSymbols: [],
        content: { status: "skipped", reason: "diff rendering only" },
      },
    ],
    skippedFiles: [],
    relatedFiles: [],
    references: [],
    diagnostics: [],
    degradations: [],
  };

  return { diff, rendered: renderReviewContextDocument(context), tailMarker };
}
