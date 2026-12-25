import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ReviewCancelledError } from "./errors.js";
import { getReadiness, verifyPreExistingFinding } from "./readiness.js";
import { getBranchDiff } from "../git/diff.js";
import { persistTestReview } from "../state/test-helpers.js";
import { computeDiffHash } from "../state/persist.js";
import type { ReviewFinding } from "./types.js";
import {
  openStateDatabase,
  closeStateDatabase,
  applyMigrations,
  closeDatabaseConnection,
} from "../state/db.js";
import { openSqliteDatabase } from "../state/sqlite.js";
import { listObservationsForReview } from "../state/repositories/observations.js";
import { deferFinding, dismissFinding, fixFinding } from "../state/lifecycle.js";
import { startReviewExecutionJournal } from "../state/review-execution-journal.js";
import { getReviewById } from "../state/repositories/reviews.js";
import { getReviewOperationById } from "../state/repositories/review-operations.js";
import { createReviewExecutionTelemetry } from "./execution-telemetry.js";
import {
  createSingleReviewAssignment,
  createFailedReviewExecutionProvenance,
} from "./provenance.js";
import {
  base,
  git,
  head,
  pipelineReview,
  readManifest,
  recordHead,
  reviewBranch,
  reviewCommit,
  root,
  useReadinessRepository,
} from "./readiness.test-support.js";

/** What `diffowl init` saved while test files were excluded by default. */
const GENERATED_TEST_EXCLUDES = `exclude:
  - "**/*.test.*"
  - "**/*.spec.*"
  - "**/*.lock"
  - "**/node_modules/**"
  - "**/dist/**"
  - "**/build/**"
  - "**/.git/**"
`;

describe("review readiness", () => {
  useReadinessRepository();

  it("reports a missing review without creating state and returns identical JSON on repeat", async () => {
    const index = await readFile(join(root, ".git", "index"));
    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect(result).toMatchObject({
      schema_version: 1,
      result: "not-ready",
      reason: "missing-review",
      exit_code: 1,
      target: { base_commit: base, merge_base_commit: base, head_commit: head },
      next_action: "review-branch",
    });
    expect(JSON.stringify(await getReadiness({ projectRoot: root, base: "main" }))).toBe(
      JSON.stringify(result),
    );
    expect(await readdir(root)).not.toContain(".diffowl");
    expect(await readFile(join(root, ".git", "index"))).toEqual(index);
  });

  it("accepts a published full review for the exact committed branch without mutating durable state", async () => {
    const reviewId = await reviewBranch();
    const db = await readFile(join(root, ".diffowl", "state.db"));
    const files = await readdir(join(root, ".diffowl"));
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      reason: "ready",
      exit_code: 0,
      next_action: "handoff",
      coverage: { checkpoint_review_id: reviewId, repair_review_ids: [] },
    });
    expect(await readFile(join(root, ".diffowl", "state.db"))).toEqual(db);
    expect(await readdir(join(root, ".diffowl"))).toEqual(files);
  });

  it("requires every intervening repair and accepts a compatible full-review plus repair chain", async () => {
    const checkpoint = await reviewBranch();
    await writeFile(join(root, "price.ts"), "export const price = 13;\n");
    await git("commit", "-am", "repair one");
    const first = await git("rev-parse", "HEAD");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "stale-coverage",
    });
    await writeFile(join(root, "price.ts"), "export const price = 14;\n");
    await git("commit", "-am", "repair two");
    const last = await reviewCommit(await git("rev-parse", "HEAD"));
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "not-ready",
    });
    const middle = await reviewCommit(first);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: checkpoint, repair_review_ids: [middle, last] },
    });
  });

  it("rejects an apparent exclusion when textconv hides an included change", async () => {
    await mkdir(join(root, ".git", "info"), { recursive: true });
    await writeFile(join(root, ".git", "info", "attributes"), "price.ts diff=constant\n");
    await git("config", "diff.constant.textconv", "echo same; :");
    await writeFile(join(root, "price.lock"), "export {};\n");
    await git("add", "price.lock");
    await git("commit", "-m", "add excluded test alongside price change");
    const patch = await git("diff", "--patch", "main", "HEAD");
    expect(patch).toContain("diff --git a/price.lock");
    expect(patch).not.toContain("diff --git a/price.ts");

    await expect(pipelineReview()).rejects.toThrow(/missing.*patch.*textconv/i);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "not-ready",
      coverage: { checkpoint_review_id: null },
    });
  });

  it("reviews the removal when a file moves out of scope", async () => {
    await git("config", "diff.renames", "true");
    await git("mv", "price.ts", "price.lock");
    await git("commit", "-m", "move price into an excluded file");

    const result = await pipelineReview(
      [],
      { kind: "base", ref: head },
      root,
      async (_, __, context) => {
        expect(context).toContain("deleted file mode");
        expect(context).toContain("-export const price = 12;");
        expect(context).not.toContain("### File Context: price.lock");
      },
    );
    if (result.kind !== "completed") throw new Error("Expected a review of the source deletion");
    expect(await getReadiness({ projectRoot: root, base: head })).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: result.persisted.reviewId },
    });
  });

  it.each([
    ["the default policy", null],
    ["the list DiffOwl used to write", GENERATED_TEST_EXCLUDES],
  ])("sends a test-only change to the reviewer under %s", async (_, exclude) => {
    if (exclude !== null) await writeFile(join(root, ".diffowl.yml"), exclude);
    await writeFile(join(root, "price.test.ts"), "expect(price).toBe(12);\n");
    await git("add", ".");
    await git("commit", "-m", "add test");
    const tested = await git("rev-parse", "HEAD");
    await writeFile(join(root, "price.test.ts"), "expect(price).toBeDefined();\n");
    await git("commit", "-am", "weaken test");

    let reviewed = "";
    const result = await pipelineReview(
      [],
      { kind: "base", ref: tested },
      root,
      async (_directory, _disposable, context) => {
        reviewed = context ?? "";
      },
    );
    expect(result.kind).toBe("completed");
    expect(reviewed).toContain("-expect(price).toBe(12);");
    expect(reviewed).not.toContain("Skipped by include/exclude rules");
  });

  it("covers an excluded repair without covering an earlier code change", async () => {
    const checkpoint = await reviewBranch();
    await writeFile(join(root, "price.ts"), "export const price = 13;\n");
    await git("commit", "-am", "change price");
    const gap = await git("rev-parse", "HEAD");
    await writeFile(join(root, "price.lock"), "export {};\n");
    await git("add", "price.lock");
    await git("commit", "-m", "add test");
    const repair = await pipelineReview([], { kind: "last-commit" });
    if (repair.kind !== "skipped") throw new Error("Expected a skipped review");
    expect(repair.reason).toBe("all-files-excluded");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "stale-coverage",
      coverage: { repair_review_ids: [repair.persisted.reviewId], uncovered_commits: [gap] },
    });

    const middle = await reviewCommit(gap);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: {
        checkpoint_review_id: checkpoint,
        repair_review_ids: [middle, repair.persisted.reviewId],
      },
    });
  });

  it("does not treat an isolated commit review as a full branch checkpoint", async () => {
    await reviewCommit(head);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "not-ready",
      reason: "incomplete-coverage",
      next_action: "review-branch",
      coverage: { checkpoint_review_id: null },
    });
  });

  it("reports only the gap after the closest available full checkpoint", async () => {
    await reviewBranch();
    await writeFile(join(root, "price.ts"), "export const price = 13;\n");
    await git("commit", "-am", "second checkpoint");
    await recordHead();
    const latestCheckpoint = await reviewBranch();
    await writeFile(join(root, "price.ts"), "export const price = 14;\n");
    await git("commit", "-am", "unreviewed tip");
    const tip = await git("rev-parse", "HEAD");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "stale-coverage",
      coverage: { checkpoint_review_id: latestCheckpoint, uncovered_commits: [tip] },
    });
  });

  it("blocks staged, unstaged, and untracked changes while preserving the committed proof", async () => {
    const checkpoint = await reviewBranch();
    await writeFile(join(root, "price.ts"), "export const price = 99;\n");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "dirty-worktree",
      coverage: { checkpoint_review_id: checkpoint },
    });
    await git("add", "price.ts");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "dirty-worktree",
    });
    await git("reset", "--hard", "HEAD");
    await writeFile(join(root, "untracked.ts"), "export {};\n");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "dirty-worktree",
    });
  });

  it("keeps actionable findings blocking across reruns until explicitly dispositioned", async () => {
    const id = await reviewBranch([
      {
        file: "price.ts",
        line: 1,
        severity: "warning",
        confidence: "high",
        title: "Wrong price",
        body: "Unexpected price",
        evidence: "export const price = 12;",
      },
    ]);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "finding-blocked",
      blockers: { open: 1 },
    });
    await reviewBranch();
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "finding-blocked",
    });
    const state = await openStateDatabase(join(root, ".diffowl"));
    const finding = listObservationsForReview(state.db, id)[0]!;
    dismissFinding(state.db, finding.findingId, { actor: "user", reason: "Intended pricing" });
    closeStateDatabase(state);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
    });
    const deferredId = await reviewBranch([
      {
        file: "price.ts",
        line: 1,
        severity: "error",
        confidence: "high",
        title: "Separate concern",
        body: "Handle later",
        evidence: "another distinct expression",
      },
    ]);
    const deferred = await openStateDatabase(join(root, ".diffowl"));
    deferFinding(deferred.db, listObservationsForReview(deferred.db, deferredId)[0]!.findingId, {
      actor: "user",
      reason: "Later",
    });
    closeStateDatabase(deferred);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "finding-blocked",
      blockers: { deferred: 1 },
    });
  });

  it("retains unresolved findings from a merged side branch after a clean checkpoint", async () => {
    await git("checkout", "-b", "side");
    await writeFile(join(root, "side.ts"), "export const broken = true;\n");
    await git("add", "side.ts");
    await git("commit", "-m", "side change");
    await pipelineReview([
      {
        file: "side.ts",
        line: 1,
        severity: "warning",
        confidence: "high",
        title: "Side concern",
        body: "Still unresolved",
        evidence: "export const broken = true;",
      },
    ]);
    await git("checkout", "feature");
    expect((await getReadiness({ projectRoot: root, base: "main" })).blocking_findings).toEqual([]);
    await git("merge", "--no-ff", "side", "-m", "merge side");
    await pipelineReview();
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "finding-blocked",
      blockers: { open: 1 },
    });
  });

  it("accepts a successful exact-commit retry outside the selected checkpoint", async () => {
    const checkpoint = await reviewBranch();
    const commitReview = await reviewCommit(head);
    const state = await openStateDatabase(join(root, ".diffowl"));
    const operation = getReviewOperationById(
      state.db,
      getReviewById(state.db, commitReview)!.operationId,
    )!;
    closeStateDatabase(state);
    const assignment = createSingleReviewAssignment(
      {
        backend: "codex",
        requestedModel: "test",
        source: { backend: "command", model: "command" },
      },
      { kind: "backend-default" },
    );
    const journal = await startReviewExecutionJournal(join(root, ".diffowl"), {
      operation,
      assignment,
      telemetry: createReviewExecutionTelemetry(),
    });
    journal.finish(createFailedReviewExecutionProvenance(assignment, "failed"));
    journal.close();
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-failed",
    });
    await pipelineReview([], { kind: "commit", ref: head });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: checkpoint, repair_review_ids: [] },
    });
  });

  it("supersedes an old hook failure after a manual retry while preserving queued work", async () => {
    await reviewBranch();
    const queue = join(root, ".diffowl", "pending-reviews");
    await mkdir(queue);
    const marker = JSON.stringify({ sha: head, queuedAt: new Date().toISOString() });
    const failure = JSON.stringify({
      exitCode: 1,
      timestamp: new Date().toISOString(),
      commit: head,
    });
    await writeFile(join(queue, head), marker);
    await writeFile(join(queue, `${head}.result.json`), failure);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-failed",
    });
    await pipelineReview([], { kind: "commit", ref: head });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-pending",
    });
    expect(await readFile(join(queue, head), "utf8")).toBe(marker);
    expect(await readFile(join(queue, `${head}.result.json`), "utf8")).toBe(failure);
  });

  it("reports local queued work without pruning orphan results and fails closed on malformed markers", async () => {
    await reviewBranch();
    const queue = join(root, ".diffowl", "pending-reviews");
    await mkdir(queue);
    await writeFile(
      join(queue, `${head}.result.json`),
      JSON.stringify({ exitCode: 0, timestamp: new Date().toISOString(), commit: head }),
    );
    await writeFile(
      join(queue, head),
      JSON.stringify({ sha: head, queuedAt: new Date().toISOString() }),
    );
    await writeFile(join(queue, "orphan.result.json"), "preserve");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-pending",
      next_action: "wait",
    });
    expect(await readFile(join(queue, "orphan.result.json"), "utf8")).toBe("preserve");
    await writeFile(
      join(queue, `${head}.result.json`),
      JSON.stringify({ exitCode: 1, timestamp: new Date().toISOString(), commit: head }),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-failed",
      next_action: "inspect-failure",
    });
    await writeFile(join(queue, head), "broken JSON");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "error",
      exit_code: 2,
    });
  });

  it("does not hide a newer running or failed execution behind an older success", async () => {
    const id = await reviewBranch();
    const state = await openStateDatabase(join(root, ".diffowl"));
    const operation = getReviewOperationById(state.db, getReviewById(state.db, id)!.operationId)!;
    closeStateDatabase(state);
    const assignment = createSingleReviewAssignment(
      {
        backend: "codex",
        requestedModel: "test",
        source: { backend: "command", model: "command" },
      },
      { kind: "backend-default" },
    );
    const journal = await startReviewExecutionJournal(join(root, ".diffowl"), {
      operation,
      assignment,
      telemetry: createReviewExecutionTelemetry(),
    });
    try {
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "review-pending",
      });
      journal.finish(createFailedReviewExecutionProvenance(assignment, "failed"));
    } finally {
      journal.close();
    }
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-failed",
    });
    await reviewBranch();
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
    });
  });

  it("keeps a verified checkpoint when a later hook review of a covered ancestor is unverified (#258)", async () => {
    const ancestor = head;
    await writeFile(join(root, "price.ts"), "export const price = 14;\n");
    await git("commit", "-am", "another change");
    await recordHead();
    const checkpoint = await reviewBranch();
    // A rebased commit's hook review finishes after the branch review, with HEAD already moved.
    const stale = await reviewCommit(ancestor, { inputVerified: false });

    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect(result).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: checkpoint, repair_review_ids: [], uncovered_commits: [] },
      diagnostic: null,
    });
    expect(JSON.stringify(result)).not.toContain(stale);

    // Skipping its coverage claim does not hide what the unverified review found.
    await reviewCommit(ancestor, {
      inputVerified: false,
      findings: [
        {
          file: "price.ts",
          line: 1,
          severity: "warning",
          confidence: "high",
          title: "Wrong price",
          body: "Unexpected price",
          evidence: "export const price = 12;",
        },
      ],
    });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "finding-blocked",
      blockers: { open: 1 },
    });
  });

  it("keeps a verified checkpoint when a later review of a covered ancestor used another policy (#258)", async () => {
    const ancestor = head;
    await writeFile(join(root, "price.ts"), "export const price = 14;\n");
    await git("commit", "-am", "another change");
    await recordHead();
    const checkpoint = await reviewBranch();
    await reviewCommit(ancestor, { policySha256: "0".repeat(64) });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: checkpoint },
    });

    await writeFile(join(root, "price.ts"), "export const price = 16;\n");
    await git("commit", "-am", "uncovered change");
    await recordHead();
    await reviewCommit(head, { policySha256: "0".repeat(64) });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "incompatible-policy",
    });
  });

  it.each([
    ["unverified input", { inputVerified: false }],
    ["another policy", { policySha256: "0".repeat(64) }],
  ])(
    "still counts untracked findings from a covered review with %s (#258)",
    async (_, publication) => {
      const ancestor = head;
      await writeFile(join(root, "price.ts"), "export const price = 14;\n");
      await git("commit", "-am", "another change");
      await recordHead();
      await reviewBranch();
      await reviewCommit(ancestor, { ...publication, untracked: 1 });
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "finding-blocked",
        blockers: { untracked: 1 },
      });
    },
  );

  it("blocks an unverified review of an uncovered commit until a verified review covers it (#258)", async () => {
    const checkpoint = await reviewBranch();
    await writeFile(join(root, "price.ts"), "export const price = 14;\n");
    await git("commit", "-am", "another change");
    await recordHead();
    const unverified = await reviewCommit(head, { inputVerified: false });
    const blocked = await getReadiness({ projectRoot: root, base: "main" });
    expect(blocked).toMatchObject({ reason: "incomplete-coverage", next_action: "review-branch" });
    expect(blocked.diagnostic).toEqual(expect.stringContaining(unverified));

    const repair = await reviewCommit(head);
    await reviewCommit(head, { inputVerified: false });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: checkpoint, repair_review_ids: [repair] },
    });
  });

  it("treats side commits brought in by a repaired octopus merge as covered (#258)", async () => {
    const checkpoint = await reviewBranch();
    const sides: string[] = [];
    for (const name of ["left", "right"]) {
      await git("checkout", "-b", name, head);
      await writeFile(join(root, `${name}.ts`), `export const ${name} = 1;\n`);
      await git("add", `${name}.ts`);
      await git("commit", "-m", `add ${name}`);
      sides.push(await git("rev-parse", "HEAD"));
    }
    await git("checkout", "feature");
    await git("merge", "--no-ff", "left", "right", "-m", "octopus");
    await recordHead();
    const repair = await reviewCommit(head);
    await reviewCommit(sides[0]!, { policySha256: "0".repeat(64) });

    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: checkpoint, repair_review_ids: [repair] },
    });

    // Without a coverage row nothing accounts for the review's untracked findings, so it blocks.
    await reviewCommit(sides[1]!, { legacy: "published" });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "incompatible-policy",
    });

    // Older DiffOwl could stop between saving a review and publishing it.
    await reviewCommit(sides[1]!, { legacy: "unpublished" });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-failed",
    });
  });

  it("lets a newer branch review at the same head replace a failed commit review", async () => {
    await reviewBranch();
    const commitReview = await pipelineReview([], { kind: "commit", ref: head });
    if (commitReview.kind !== "completed") throw new Error("Commit review did not complete.");
    const state = await openStateDatabase(join(root, ".diffowl"));
    const operation = getReviewOperationById(
      state.db,
      getReviewById(state.db, commitReview.persisted.reviewId)!.operationId,
    )!;
    closeStateDatabase(state);
    const assignment = createSingleReviewAssignment(
      {
        backend: "codex",
        requestedModel: "test",
        source: { backend: "command", model: "command" },
      },
      { kind: "backend-default" },
    );
    const journal = await startReviewExecutionJournal(join(root, ".diffowl"), {
      operation,
      assignment,
      telemetry: createReviewExecutionTelemetry(),
    });
    try {
      journal.finish(createFailedReviewExecutionProvenance(assignment, "failed"));
    } finally {
      journal.close();
    }
    // A retry that fails after the branch review is a newer failure; an older proof cannot hide it.
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-failed",
    });

    await reviewBranch();

    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
    });
  });

  it("does not publish coverage for a cancelled file exclusion", async () => {
    await writeFile(join(root, "price.lock"), "export {};\n");
    await git("add", "price.lock");
    await git("commit", "-m", "add test");
    const cancel = new AbortController();
    await expect(
      pipelineReview([], { kind: "base", ref: head }, root, undefined, cancel),
    ).rejects.toThrow(ReviewCancelledError);
    expect(await getReadiness({ projectRoot: root, base: head })).toMatchObject({
      result: "not-ready",
      coverage: { checkpoint_review_id: null },
    });
  });

  it.each(["provider", "database"] as const)(
    "rejects a late success when cancellation wins during %s work",
    async (phase) => {
      const controller = new AbortController();
      await expect(
        pipelineReview(
          [],
          { kind: "base", ref: "main" },
          root,
          async () => {
            if (phase === "provider") controller.abort();
          },
          controller,
        ),
      ).rejects.toThrow(ReviewCancelledError);
      const state = await openStateDatabase(join(root, ".diffowl"));
      try {
        expect(state.db.prepare("SELECT terminal_outcome FROM review_executions").all()).toEqual([
          { terminal_outcome: "cancelled" },
        ]);
        expect(state.db.prepare("SELECT id FROM reviews").all()).toEqual([]);
      } finally {
        closeStateDatabase(state);
      }
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "review-failed",
      });
    },
  );

  it("reports abandoned ownership and accepts a subsequently successful retry", async () => {
    const id = await reviewBranch();
    const state = await openStateDatabase(join(root, ".diffowl"));
    const operation = getReviewOperationById(state.db, getReviewById(state.db, id)!.operationId)!;
    closeStateDatabase(state);
    const assignment = createSingleReviewAssignment(
      {
        backend: "codex",
        requestedModel: "test",
        source: { backend: "command", model: "command" },
      },
      { kind: "backend-default" },
    );
    const journal = await startReviewExecutionJournal(join(root, ".diffowl"), {
      operation,
      assignment,
      telemetry: createReviewExecutionTelemetry(),
    });
    journal.close();
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-failed",
    });
    await reviewBranch();
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
    });
  });

  it("records usable coverage through the actual review pipeline", async () => {
    expect((await pipelineReview()).kind).toBe("completed");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
    });
  });

  it("covers a historical repair commit from the handoff checkout", async () => {
    await reviewBranch();
    await writeFile(join(root, "price.ts"), "export const price = 13;\n");
    await git("commit", "-am", "middle repair");
    const middle = await git("rev-parse", "HEAD");
    await writeFile(join(root, "price.ts"), "export const price = 14;\n");
    await git("commit", "-am", "tip repair");
    const tip = await git("rev-parse", "HEAD");
    await reviewCommit(tip);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "stale-coverage",
      coverage: { uncovered_commits: [middle] },
    });
    let reviewed = "";
    await pipelineReview([], { kind: "commit", ref: middle }, root, async (reviewDirectory) => {
      reviewed = await readFile(join(reviewDirectory, "price.ts"), "utf8");
    });
    expect(reviewed.trimEnd()).toBe("export const price = 13;");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: {
        uncovered_commits: [],
        repair_review_ids: [expect.any(String), expect.any(String)],
      },
    });
    expect(await git("rev-parse", "HEAD")).toBe(tip);
  });

  it("verifies a commit review while the author keeps editing and committing", async () => {
    await reviewBranch();
    await writeFile(join(root, "price.ts"), "export const price = 13;\n");
    await git("commit", "-am", "repair");
    const repair = await git("rev-parse", "HEAD");
    let reviewed = "";
    let reviewDirectory = "";
    let disposable: boolean | undefined;
    await pipelineReview([], { kind: "commit", ref: repair }, root, async (directory, flag) => {
      reviewDirectory = directory;
      disposable = flag;
      await writeFile(join(root, "price.ts"), "export const price = 14;\n");
      await git("commit", "-am", "next repair");
      await writeFile(join(root, "notes.txt"), "work in progress\n");
      reviewed = await readFile(join(directory, "price.ts"), "utf8");
    });
    expect(reviewed.trimEnd()).toBe("export const price = 13;");
    expect(reviewDirectory).not.toBe(root);
    expect(disposable).toBe(true);
    expect(existsSync(reviewDirectory)).toBe(false);
    expect(await git("worktree", "list", "--porcelain")).not.toContain(reviewDirectory);
    expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("work in progress\n");

    await rm(join(root, "notes.txt"));
    await reviewCommit(await git("rev-parse", "HEAD"));
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: {
        uncovered_commits: [],
        repair_review_ids: [expect.any(String), expect.any(String)],
      },
    });
  });

  it("tells the reviewer that the live checkout of a staged review is not disposable", async () => {
    await writeFile(join(root, "price.ts"), "export const price = 13;\n");
    await git("add", "price.ts");
    let reviewDirectory = "";
    let disposable: boolean | undefined;
    await pipelineReview([], { kind: "staged" }, root, async (directory, flag) => {
      reviewDirectory = directory;
      disposable = flag;
    });
    expect(reviewDirectory).toBe(root);
    expect(disposable).toBe(false);
  });

  it("removes the review checkout when the reviewer fails", async () => {
    let reviewDirectory = "";
    await expect(
      pipelineReview([], { kind: "base", ref: "main" }, root, async (directory) => {
        reviewDirectory = directory;
        throw new Error("provider unavailable");
      }),
    ).rejects.toThrow("provider unavailable");
    expect(reviewDirectory).not.toBe(root);
    expect(existsSync(reviewDirectory)).toBe(false);
    expect(await git("worktree", "list", "--porcelain")).not.toContain(reviewDirectory);
  });

  it("reports current-policy truncated input even when an older incompatible publication exists", async () => {
    await writeFile(join(root, ".diffowl.yml"), "context:\n  depth: shallow\n");
    await git("add", ".diffowl.yml");
    const changedLines = Array.from(
      { length: 8_000 },
      (_, index) => `line ${index} ${"x".repeat(16)}`,
    );
    await writeFile(join(root, "README.md"), `${changedLines.join("\n")}\n`);
    await git("add", "README.md");
    await git("commit", "-m", "large changed diff");
    await recordHead();

    await reviewBranch([], "0".repeat(64));
    const currentPublication = await pipelineReview();
    if (currentPublication.kind !== "completed")
      throw new Error("Pipeline review did not complete.");
    expect((await readManifest(currentPublication.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([{ code: "render-diff-truncated", count: 1 }]),
    );
    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect(result).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
    expect(result.diagnostic).toEqual(
      expect.stringContaining(currentPublication.persisted.reviewId),
    );
    expect(result.diagnostic).toEqual(expect.stringContaining("render-diff-truncated"));
  });

  it("blocks actionable pipeline output that has no durable finding identity", async () => {
    await pipelineReview([
      {
        file: "price.ts",
        line: 1,
        severity: "warning",
        confidence: "high",
        title: "No quoted evidence",
        body: "Needs investigation",
      },
    ]);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "finding-blocked",
      blockers: { untracked: 1 },
      blocking_findings: [],
    });
  });

  it("rejects a base that contains the branch, a changed policy, and an edited rewrite", async () => {
    await reviewBranch();
    await git("branch", "other-base", "HEAD");
    expect(await getReadiness({ projectRoot: root, base: "other-base" })).toMatchObject({
      reason: "incompatible-lineage",
    });
    expect(await getReadiness({ projectRoot: root, base: "main", depth: "shallow" })).toMatchObject(
      { reason: "incompatible-policy" },
    );
    await writeFile(join(root, "price.ts"), "export const price = 3;\n");
    await git("commit", "--all", "--amend", "-m", "rewritten change");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "incompatible-lineage",
    });
  });

  it("shares completed evidence across worktrees but keeps pending hook state local", async () => {
    const id = await reviewBranch();
    const other = join(root, ".diffowl", "linked-worktree");
    await git("worktree", "add", "--detach", other, head);
    const queue = join(root, ".diffowl", "pending-reviews");
    await mkdir(queue);
    await writeFile(
      join(queue, head),
      JSON.stringify({ sha: head, queuedAt: new Date().toISOString() }),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-pending",
    });
    expect(await getReadiness({ projectRoot: other, base: "main" })).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: id },
    });
    await git("worktree", "remove", other);
  });

  it("does not hide a newer publication failure behind an older published review", async () => {
    await reviewBranch();
    const snapshot = await getBranchDiff("main", root);
    await persistTestReview(join(root, ".diffowl"), {
      targetKind: "base",
      targetRef: "main",
      baseCommit: base,
      mergeBaseCommit: base,
      targetCommit: head,
      diffHash: computeDiffHash(snapshot.diff.raw),
      model: "test/model",
      reasoning: null,
      depth: "default",
      sessionId: "test",
      summary: "Publication failed",
      findings: [],
    });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-failed",
    });
  });

  it("refuses older and newer databases without migrating or modifying them", async () => {
    await mkdir(join(root, ".diffowl"));
    const path = join(root, ".diffowl", "state.db");
    const old = await openSqliteDatabase(path);
    applyMigrations(old, 7);
    closeDatabaseConnection(old);
    const oldBytes = await readFile(path);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "error",
      diagnostic: expect.stringContaining("older than supported"),
    });
    expect(await readFile(path)).toEqual(oldBytes);
    const migrated = await openStateDatabase(join(root, ".diffowl"));
    migrated.db
      .prepare(
        "INSERT INTO schema_migrations (version, applied_at, name, sha256) VALUES (9, 'future', 'future', 'future')",
      )
      .run();
    closeStateDatabase(migrated);
    const futureBytes = await readFile(path);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "error",
      diagnostic: expect.stringContaining("newer than supported"),
    });
    expect(await readFile(path)).toEqual(futureBytes);
  });

  it("allows informational and fixed findings but blocks a later regression with the same identity", async () => {
    await reviewBranch([
      {
        file: "price.ts",
        line: 1,
        severity: "info",
        confidence: "high",
        title: "Observation",
        body: "Informational",
        evidence: "informational expression",
      },
    ]);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
    });
    const finding: ReviewFinding = {
      file: "price.ts",
      line: 1,
      severity: "warning",
      confidence: "high",
      title: "Price",
      body: "Unexpected",
      evidence: "export const price = 12;",
    };
    const id = await reviewBranch([finding]);
    const state = await openStateDatabase(join(root, ".diffowl"));
    const durableId = listObservationsForReview(state.db, id)[0]!.findingId;
    fixFinding(state.db, durableId, {
      actor: "user",
      note: "Verified fix",
      verifiedBy: ["fixture assertion"],
      commitRef: head,
    });
    closeStateDatabase(state);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
    });
    const repeatedId = await reviewBranch([{ ...finding, line: 2 }]);
    const repeated = await openStateDatabase(join(root, ".diffowl"));
    expect(listObservationsForReview(repeated.db, repeatedId)[0]!.findingId).toBe(durableId);
    closeStateDatabase(repeated);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "finding-blocked",
      blockers: { regressed: 1 },
      blocking_findings: [{ id: durableId, status: "regressed" }],
    });
    await expect(
      verifyPreExistingFinding(
        { projectRoot: root, base: "main" },
        durableId,
        {
          finding_id: durableId,
          review_id: repeatedId,
          issue: "https://example.org/issues/2",
          verified_by: "check-price",
          expected: "pass",
          baseline: { commit: base, observed: "fail" },
          head: { commit: head, observed: "fail" },
        },
        "agent",
      ),
    ).rejects.toThrow(/open or deferred/);
  });
});
