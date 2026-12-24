import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTempDir } from "../test/helpers.js";
import { ReviewCancelledError } from "./errors.js";
import * as preExisting from "../state/pre-existing.js";
import { PreExistingComparisonSchema } from "../state/pre-existing.js";
import { getReadiness, verifyPreExistingFinding } from "./readiness.js";
import { acceptPolicyChange, type PolicyConfirmationIo } from "./policy-change.js";
import { getBranchDiff, getCommitComparison } from "../git/diff.js";
import { loadConfigFromRoot } from "../config.js";
import { persistTestReview } from "../state/test-helpers.js";
import { computeDiffHash, updatePersistedReview } from "../state/persist.js";
import { reviewPolicySha256 } from "./coverage.js";
import type { ReviewFinding } from "./types.js";
import {
  openStateDatabase,
  closeStateDatabase,
  applyMigrations,
  closeDatabaseConnection,
} from "../state/db.js";
import { openSqliteDatabase } from "../state/sqlite.js";
import { listObservationsForReview } from "../state/repositories/observations.js";
import { deferFinding, dismissFinding, fixFinding, reopenFinding } from "../state/lifecycle.js";
import { startReviewExecutionJournal } from "../state/review-execution-journal.js";
import { getReviewById } from "../state/repositories/reviews.js";
import { getReviewOperationById } from "../state/repositories/review-operations.js";
import { createReviewExecutionTelemetry } from "./execution-telemetry.js";
import {
  createSingleReviewAssignment,
  createFailedReviewExecutionProvenance,
} from "./provenance.js";
import { defaultReviewPipelineDeps, runReviewPipeline } from "./run.js";
import type { ReviewTarget } from "./target.js";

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
  let template: string;
  let initialBase: string;
  let initialHead: string;
  let root: string;
  let base: string;
  let head: string;
  let warnings: string[];
  const git = async (...args: string[]) =>
    (
      await execa("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args], {
        cwd: root,
      })
    ).stdout;

  beforeAll(async () => {
    template = await mkdtemp(join(tmpdir(), "diffowl-readiness-template-"));
    root = template;
    await git("init", "-b", "main");
    await git("config", "user.email", "test@example.com");
    await git("config", "user.name", "Readiness Test");
    await writeFile(join(root, ".gitignore"), ".diffowl/\n");
    await writeFile(join(root, "price.ts"), "export const price = 10;\n");
    await git("add", ".");
    await git("commit", "-m", "base");
    initialBase = await git("rev-parse", "HEAD");
    await git("checkout", "-b", "feature");
    await writeFile(join(root, "price.ts"), "export const price = 12;\n");
    await git("commit", "-am", "change");
    initialHead = await git("rev-parse", "HEAD");
  });

  afterAll(() => removeTempDir(template));

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "diffowl-readiness-"));
    // Copy .git too. Tests move both branches and write state in the repository.
    await cp(template, root, { recursive: true });
    base = initialBase;
    head = initialHead;
    warnings = [];
  });

  afterEach(async () => {
    await removeTempDir(root);
  });

  async function reviewBranch(
    findings: ReviewFinding[] = [],
    policySha256?: string,
    inputVerified = true,
  ) {
    const snapshot = await getBranchDiff("main", root);
    const effectivePolicySha256 =
      policySha256 ?? reviewPolicySha256(await loadConfigFromRoot(root), "default");
    const persisted = await persistTestReview(join(root, ".diffowl"), {
      targetKind: "base",
      targetRef: "main",
      baseCommit: base,
      mergeBaseCommit: await git("merge-base", base, head),
      targetCommit: head,
      diffHash: computeDiffHash(snapshot.diff.raw),
      model: "test/model",
      reasoning: null,
      depth: "default",
      sessionId: "test",
      summary: "Reviewed",
      findings,
    });
    await updatePersistedReview(join(root, ".diffowl"), persisted.reviewId, {
      reportPath: "review.md",
      coverage: {
        policySha256: effectivePolicySha256,
        inputVerified,
        untrackedActionableCount: 0,
      },
    });
    return persisted.reviewId;
  }

  async function reviewCommit(
    commit: string,
    {
      inputVerified = true,
      findings = [],
      policySha256,
      recordCoverage = true,
      untrackedActionableCount = 0,
    }: {
      inputVerified?: boolean;
      findings?: ReviewFinding[];
      policySha256?: string;
      untrackedActionableCount?: number;
      /** False leaves no coverage row, like a publication from before schema 8. */
      recordCoverage?: boolean;
    } = {},
  ) {
    const snapshot = await getCommitComparison(commit, root);
    const persisted = await persistTestReview(join(root, ".diffowl"), {
      targetKind: "commit",
      targetRef: commit,
      baseCommit: snapshot.baseCommit,
      targetCommit: commit,
      diffHash: computeDiffHash(snapshot.diff.raw),
      model: "another/model",
      reasoning: null,
      depth: "default",
      sessionId: "test",
      summary: "Repair reviewed",
      findings,
    });
    await updatePersistedReview(join(root, ".diffowl"), persisted.reviewId, {
      reportPath: "repair.md",
      ...(recordCoverage && {
        coverage: {
          policySha256:
            policySha256 ?? reviewPolicySha256(await loadConfigFromRoot(root), "default"),
          inputVerified,
          untrackedActionableCount,
        },
      }),
    });
    return persisted.reviewId;
  }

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
    head = await git("rev-parse", "HEAD");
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

  describe("verified pre-existing findings", () => {
    const warning: ReviewFinding = {
      file: "price.ts",
      line: 1,
      severity: "warning",
      confidence: "high",
      title: "Currency missing",
      body: "Price needs a currency",
      evidence: "currency missing",
    };

    async function comparison() {
      const reviewId = await reviewBranch([warning]);
      const { blocking_findings } = await getReadiness({ projectRoot: root, base: "main" });
      return {
        finding_id: blocking_findings[0]!.id,
        review_id: reviewId,
        issue: "https://example.org/issues/1",
        verified_by: "check-currency",
        expected: "currency set",
        baseline: { commit: base, observed: "missing" },
        head: { commit: head, observed: "missing" },
      };
    }

    it("requires a tracked, matching failure on the exact clean revisions and review", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      const verify = (changes: Partial<typeof evidence>) =>
        verifyPreExistingFinding(
          options,
          evidence.finding_id,
          { ...evidence, ...changes },
          "agent",
        );
      for (const change of [
        { issue: "issue-1" },
        { verified_by: " " },
        { head: { commit: head, observed: " " } },
      ]) {
        expect(PreExistingComparisonSchema.safeParse({ ...evidence, ...change }).success).toBe(
          false,
        );
      }
      await expect(verify({ finding_id: "another" })).rejects.toThrow(/finding ID/);
      await expect(verify({ review_id: "older" })).rejects.toThrow(/review ID/);
      await expect(verify({ baseline: evidence.head })).rejects.toThrow(/merge base/);
      await expect(verify({ head: evidence.baseline })).rejects.toThrow(/HEAD/);
      await expect(verify({ expected: "missing" })).rejects.toThrow(/same failure/);
      await expect(verify({ head: { commit: head, observed: "changed" } })).rejects.toThrow(
        /same failure/,
      );
      expect(await getReadiness(options)).toMatchObject({ reason: "finding-blocked" });
      await writeFile(join(root, "extra"), "dirty");
      await expect(verify({})).rejects.toThrow(/local changes/);
      expect(existsSync(join(root, ".diffowl", "pre-existing"))).toBe(false);
    }, 30000);

    it("keeps a deferral visible and expires the verification after a lifecycle round trip", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      const id = evidence.finding_id;
      const decision = { actor: "agent" as const, reason: "Tracked separately" };
      const state = await openStateDatabase(join(root, ".diffowl"));
      deferFinding(state.db, id, decision);
      closeStateDatabase(state);
      expect(await getReadiness(options)).toMatchObject({ blockers: { deferred: 1 } });
      await verifyPreExistingFinding(options, id, evidence, "agent");
      expect(await getReadiness(options)).toMatchObject({
        result: "ready",
        blockers: { deferred: 0 },
        pre_existing_findings: [{ id, status: "deferred", review_id: evidence.review_id }],
      });
      const reopened = await openStateDatabase(join(root, ".diffowl"));
      reopenFinding(reopened.db, id, decision);
      deferFinding(reopened.db, id, decision);
      closeStateDatabase(reopened);
      expect(await getReadiness(options)).toMatchObject({
        reason: "finding-blocked",
        blockers: { deferred: 1 },
      });
    });

    it("does not carry evidence to another base, policy, observation or head, or grant missing review coverage", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "agent");
      expect(await getReadiness({ ...options, depth: "shallow" })).toMatchObject({
        reason: "finding-blocked",
      });
      await git("checkout", "-b", "advanced", "main");
      await git("commit", "--allow-empty", "-m", "advance base");
      await git("checkout", "feature");
      expect(await getReadiness({ ...options, base: "advanced" })).toMatchObject({
        reason: "finding-blocked",
      });
      expect(await getReadiness(options)).toMatchObject({ result: "ready" });
      const latest = await reviewBranch([warning]);
      expect(await getReadiness(options)).toMatchObject({
        blocking_findings: [{ id: evidence.finding_id, review_id: latest }],
      });
      evidence.review_id = latest;
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "agent");
      await git("commit", "--allow-empty", "-m", "repair");
      expect(await getReadiness(options)).toMatchObject({ reason: "finding-blocked" });
      evidence.head.commit = await git("rev-parse", "HEAD");
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "agent");
      expect(await getReadiness(options)).toMatchObject({
        reason: "stale-coverage",
        blockers: { open: 0 },
      });
    }, 30000);

    it("ignores a later observation of the same finding on a different branch", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "agent");
      await git("checkout", "-b", "other", "main");
      await writeFile(join(root, "price.ts"), "export const price = 14;\n");
      await git("commit", "-am", "unrelated price change");
      head = await git("rev-parse", "HEAD");
      const other = await reviewBranch([warning]);
      expect(await getReadiness(options)).toMatchObject({
        blocking_findings: [{ id: evidence.finding_id, review_id: other }],
      });
      await git("checkout", "feature");
      expect(await getReadiness(options)).toMatchObject({
        result: "ready",
        pre_existing_findings: [{ id: evidence.finding_id, review_id: evidence.review_id }],
      });
    }, 30000);

    it("rejects a mixed snapshot when a finding reopens during the receipt read", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "agent");
      const receipt = join(root, ".diffowl", "pre-existing");
      const path = join(receipt, (await readdir(receipt))[0]!);
      const pending = await readFile(path);
      await rm(path);
      const another = await reviewBranch([
        { ...warning, title: "Wrong tax", evidence: "wrong tax" },
      ]);
      const state = await openStateDatabase(join(root, ".diffowl"));
      const otherId = listObservationsForReview(state.db, another)[0]!.findingId;
      fixFinding(state.db, otherId, {
        actor: "user",
        note: "Checked tax",
        verifiedBy: ["check-tax"],
        commitRef: head,
      });
      closeStateDatabase(state);
      const read = preExisting.readPreExistingFinding;
      const intercept = vi
        .spyOn(preExisting, "readPreExistingFinding")
        .mockImplementationOnce(async (dir, scope) => {
          // A blocks until B has reopened. There is no instant when both are clear.
          const writer = await openStateDatabase(dir);
          reopenFinding(writer.db, otherId, { actor: "user", reason: "Still reproducible" });
          closeStateDatabase(writer);
          await writeFile(path, pending);
          return read(dir, scope);
        });
      try {
        const invalid = await getReadiness(options);
        expect(invalid).toMatchObject({
          reason: "operational-error",
          diagnostic: expect.stringContaining("Review state changed"),
          blocking_findings: [],
        });
        expect(invalid.pre_existing_findings).toBeUndefined();
      } finally {
        intercept.mockRestore();
      }
      expect(await getReadiness(options)).toMatchObject({
        reason: "finding-blocked",
        blocking_findings: [{ id: otherId }],
      });
    }, 30000);

    it("rejects malformed direct calls before they can replace a valid receipt", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      const verified = await verifyPreExistingFinding(
        options,
        evidence.finding_id,
        evidence,
        "agent",
      );
      await expect(
        verifyPreExistingFinding(
          options,
          evidence.finding_id,
          { ...evidence, verified_by: "  " },
          "agent",
        ),
      ).rejects.toThrow();
      expect(await getReadiness(options)).toMatchObject({
        result: "ready",
        pre_existing_findings: [verified],
      });
    }, 30000);

    it("does not report success when a lifecycle change races the receipt write", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      const id = evidence.finding_id;
      const record = preExisting.recordPreExistingFinding;
      const intercept = vi
        .spyOn(preExisting, "recordPreExistingFinding")
        .mockImplementationOnce(async (dir, scope, data, actor) => {
          const writer = await openStateDatabase(dir);
          deferFinding(writer.db, id, { actor: "user", reason: "Needs review" });
          closeStateDatabase(writer);
          return record(dir, scope, data, actor);
        });
      try {
        await expect(verifyPreExistingFinding(options, id, evidence, "agent")).rejects.toThrow(
          /changed during verification/,
        );
      } finally {
        intercept.mockRestore();
      }
      expect(await getReadiness(options)).toMatchObject({
        reason: "finding-blocked",
        blocking_findings: [{ id, status: "deferred" }],
      });
    }, 30000);

    it("fails closed on a damaged receipt without rewriting it", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "user");
      const directory = join(root, ".diffowl", "pre-existing");
      const path = join(directory, (await readdir(directory))[0]!);
      await writeFile(path, "{}");
      expect(await getReadiness(options)).toMatchObject({
        reason: "operational-error",
        exit_code: 2,
      });
      expect(await readFile(path, "utf8")).toBe("{}");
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
    head = await git("rev-parse", "HEAD");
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
    head = await git("rev-parse", "HEAD");
    const checkpoint = await reviewBranch();
    await reviewCommit(ancestor, { policySha256: "0".repeat(64) });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: checkpoint },
    });

    await writeFile(join(root, "price.ts"), "export const price = 16;\n");
    await git("commit", "-am", "uncovered change");
    head = await git("rev-parse", "HEAD");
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
      head = await git("rev-parse", "HEAD");
      await reviewBranch();
      await reviewCommit(ancestor, { ...publication, untrackedActionableCount: 1 });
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
    head = await git("rev-parse", "HEAD");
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
    head = await git("rev-parse", "HEAD");
    const repair = await reviewCommit(head);
    await reviewCommit(sides[0]!, { policySha256: "0".repeat(64) });

    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: checkpoint, repair_review_ids: [repair] },
    });

    // Without a coverage row nothing accounts for the review's untracked findings, so it blocks.
    await reviewCommit(sides[1]!, { recordCoverage: false });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "incompatible-policy",
    });
  });

  describe("merges of the base (#242)", () => {
    async function moveMain(path: string, content: string) {
      await git("checkout", "main");
      await writeFile(join(root, path), content);
      await git("add", path);
      await git("commit", "-m", `main changes ${path}`);
      await git("checkout", "feature");
    }

    it("carries a checkpoint across a clean merge of the base without another review", async () => {
      await reviewBranch();
      await moveMain("other.ts", "export const other = 1;\n");
      await git("merge", "--no-ff", "main", "-m", "merge main");
      head = await git("rev-parse", "HEAD");

      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
    });

    it("ignores an old failed review of a clean merge of the base", async () => {
      await reviewBranch();
      await moveMain("other.ts", "export const other = 1;\n");
      await git("merge", "--no-ff", "main", "-m", "merge main");
      head = await git("rev-parse", "HEAD");
      const queue = join(root, ".diffowl", "pending-reviews");
      await mkdir(queue, { recursive: true });
      await writeFile(
        join(queue, head),
        JSON.stringify({ sha: head, queuedAt: new Date().toISOString() }),
      );
      await writeFile(
        join(queue, `${head}.result.json`),
        JSON.stringify({ exitCode: 1, timestamp: new Date().toISOString(), commit: head }),
      );

      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
    });

    it("lets a checkpoint cover a clean merge of the base whose own branch review is unverified (#258)", async () => {
      const checkpoint = await reviewBranch();
      await moveMain("other.ts", "export const other = 1;\n");
      await git("merge", "--no-ff", "main", "-m", "merge main");
      head = await git("rev-parse", "HEAD");
      base = await git("rev-parse", "main");
      await reviewBranch([], undefined, false);

      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
        coverage: { checkpoint_review_id: checkpoint },
      });
    });

    it("requires a review of the conflict resolution in a merge of the base", async () => {
      await reviewBranch();
      await moveMain("price.ts", "export const price = 11;\n");
      await expect(git("merge", "main")).rejects.toThrow();
      await writeFile(join(root, "price.ts"), "export const price = 12;\n");
      await git("add", "price.ts");
      await git("commit", "--no-edit");
      head = await git("rev-parse", "HEAD");
      const objectsBefore = await git("count-objects", "-v");
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "stale-coverage",
        next_action: "review-uncovered-change",
        coverage: { uncovered_commits: [head] },
      });
      // The query is read-only, including the merge it synthesizes to classify the commit.
      expect(await git("count-objects", "-v")).toBe(objectsBefore);

      await pipelineReview([], { kind: "commit", ref: head });

      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
    });

    it("requires a review of a conflicted merge even when its result matches one side", async () => {
      await reviewBranch();
      await git("checkout", "main");
      await git("rm", "-q", "price.ts");
      await git("commit", "-m", "main deletes price");
      await git("checkout", "feature");
      await expect(git("merge", "main")).rejects.toThrow();
      await git("add", "price.ts");
      await git("commit", "--no-edit");
      head = await git("rev-parse", "HEAD");

      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "stale-coverage",
        coverage: { uncovered_commits: [head] },
      });
    });

    it("requires a branch review when a merge brings in history outside the base", async () => {
      await reviewBranch();
      await git("checkout", "-b", "side", base);
      await writeFile(join(root, "side.ts"), "export const side = 1;\n");
      await git("add", "side.ts");
      await git("commit", "-m", "side change");
      await git("checkout", "feature");
      await git("merge", "--no-ff", "side", "-m", "merge side");
      head = await git("rev-parse", "HEAD");
      await pipelineReview([], { kind: "commit", ref: head });

      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "not-ready",
        next_action: "review-branch",
      });
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
    });

    it("does not carry a checkpoint to a base the branch has not merged", async () => {
      await reviewBranch();
      await moveMain("other.ts", "export const other = 1;\n");
      await git("merge", "--no-ff", "main", "-m", "merge main");
      head = await git("rev-parse", "HEAD");
      await moveMain("later.ts", "export const later = 1;\n");

      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "not-ready",
        next_action: "review-branch",
      });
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

  async function pipelineReview(
    findings: ReviewFinding[] = [],
    target: ReviewTarget = { kind: "base", ref: "main" },
    directory = root,
    duringReview: (
      reviewDirectory: string,
      disposableDirectory?: boolean,
      localContext?: string,
    ) => Promise<void> = async () => {},
    cancel?: AbortController,
  ) {
    const config = await loadConfigFromRoot(root);
    const assignment = createSingleReviewAssignment(
      {
        backend: "codex",
        requestedModel: "test",
        source: { backend: "command", model: "command" },
      },
      { kind: "backend-default" },
    );
    return runReviewPipeline(
      {
        target,
        config,
        ...(cancel && { signal: cancel.signal }),
        depth: config.context.depth,
        verbose: false,
        projectRoot: directory,
        diffOwlDir: join(root, ".diffowl"),
        timings: [],
        persistEmptyDiff: false,
        onWarning: (message) => warnings.push(message),
        executor: {
          assignment,
          async execute(options) {
            await duringReview(
              options.review.directory,
              options.review.disposableDirectory,
              options.review.localContext,
            );
            return {
              review: { report: { summary: "Reviewed", findings }, sessionId: "test" },
              timings: [],
              runtimeProvenance: {
                cohortId: null,
                reviewerId: assignment.reviewerId,
                role: "single",
                backend: "codex",
                requestedModel: "test",
                effectiveModel: "test",
                preferenceSource: { backend: "command", model: "command" },
                reasoningEffort: null,
                sessionId: "test",
                terminalOutcome: "completed",
              },
            };
          },
        },
      },
      {
        ...defaultReviewPipelineDeps,
        persistSkippedReview(dir, input) {
          const pending = defaultReviewPipelineDeps.persistSkippedReview(dir, input);
          cancel?.abort();
          return pending;
        },
        persistCanonicalReview(dir, input) {
          const pending = defaultReviewPipelineDeps.persistCanonicalReview(dir, input);
          cancel?.abort();
          return pending;
        },
        async writeMarkdownReport(_diffOwlDir, markdown) {
          const path = join(root, ".diffowl", "review.md");
          await writeFile(path, markdown);
          return path;
        },
      },
    );
  }

  async function readManifest(reviewId: string) {
    const state = await openStateDatabase(join(root, ".diffowl"));
    try {
      const review = getReviewById(state.db, reviewId);
      if (review === undefined) throw new Error(`Missing review ${reviewId}.`);
      const operation = getReviewOperationById(state.db, review.operationId);
      if (operation === undefined) throw new Error(`Missing operation for review ${reviewId}.`);
      return operation.contextManifest;
    } finally {
      closeStateDatabase(state);
    }
  }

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
    await pipelineReview();
    await writeFile(join(root, "price.ts"), "export const price = 13;\n");
    await git("commit", "-am", "middle repair");
    const middle = await git("rev-parse", "HEAD");
    await writeFile(join(root, "price.ts"), "export const price = 14;\n");
    await git("commit", "-am", "tip repair");
    const tip = await git("rev-parse", "HEAD");
    await pipelineReview([], { kind: "commit", ref: tip });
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
    await pipelineReview();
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
    await pipelineReview([], { kind: "commit", ref: await git("rev-parse", "HEAD") });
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

  it("accepts a large README with a tiny edit when only bounded related test context is truncated", async () => {
    const readme = `# Review guide\n${"Context line.\n".repeat(2_000)}`;
    await writeFile(join(root, "README.md"), readme);
    await writeFile(
      join(root, "README.test.md"),
      `# Related fixture\n${"Fixture line.\n".repeat(600)}`,
    );
    await git("add", "README.md", "README.test.md");
    await git("commit", "-m", "add large review guide");
    await git("branch", "-f", "main", "HEAD");
    await writeFile(
      join(root, "README.md"),
      readme.replace("# Review guide", "# Updated review guide"),
    );
    await git("add", "README.md");
    await git("commit", "-m", "update review guide");
    head = await git("rev-parse", "HEAD");

    const pipeline = await pipelineReview();
    expect(pipeline.kind).toBe("completed");
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([{ code: "related-file-truncated", count: 1 }]),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      reason: "ready",
    });
  });

  it("accepts a large changed plain-text file when its bounded file input is truncated", async () => {
    const notes = `${Array.from({ length: 180 }, (_, index) => `line ${index} ${"x".repeat(80)}`).join("\n")}\n`;
    await writeFile(join(root, "large-notes.txt"), notes);
    await git("add", "large-notes.txt");
    await git("commit", "-m", "add large notes fixture");
    await git("branch", "-f", "main", "HEAD");
    const changedNotes = `${Array.from(
      { length: 180 },
      (_, index) => `line ${index} ${index < 100 ? "y" : "x"}${"x".repeat(79)}`,
    ).join("\n")}\n`;
    await writeFile(join(root, "large-notes.txt"), changedNotes);
    await git("add", "large-notes.txt");
    await git("commit", "-m", "change large notes fixture");
    head = await git("rev-parse", "HEAD");

    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([{ code: "changed-file-truncated", count: 1 }]),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      reason: "ready",
    });
  });

  it("accepts a complete default diff beyond the former rendering limit", async () => {
    const changedLines = Array.from(
      { length: 8_000 },
      (_, index) => `line ${index} ${"x".repeat(16)}`,
    );
    await writeFile(join(root, "README.md"), `${changedLines.join("\n")}\n`);
    await git("add", "README.md");
    await git("commit", "-m", "large changed diff");
    head = await git("rev-parse", "HEAD");
    const pipeline = await pipelineReview();
    expect(pipeline.kind).toBe("completed");
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).not.toContainEqual(
      { code: "render-diff-truncated", count: 1 },
    );
    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect(result).toMatchObject({ result: "ready", reason: "ready" });
  });

  it("does not turn a successful review with a truncated shallow diff into complete coverage", async () => {
    await writeFile(join(root, ".diffowl.yml"), "context:\n  depth: shallow\n");
    await git("add", ".diffowl.yml");
    const changedLines = Array.from(
      { length: 8_000 },
      (_, index) => `line ${index} ${"x".repeat(16)}`,
    );
    await writeFile(join(root, "README.md"), `${changedLines.join("\n")}\n`);
    await git("add", "README.md");
    await git("commit", "-m", "large changed diff");
    head = await git("rev-parse", "HEAD");
    const pipeline = await pipelineReview();
    expect(pipeline.kind).toBe("completed");
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([{ code: "render-diff-truncated", count: 1 }]),
    );
    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect(result).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
    expect(result.diagnostic).toEqual(expect.stringContaining("render-diff-truncated"));
    expect(result.diagnostic).toEqual(expect.stringContaining(pipeline.persisted.reviewId));
  });

  it("does not turn a successful review with a collection-truncated diff into complete coverage", async () => {
    const changedLines = Array.from(
      { length: 80_000 },
      (_, index) => `line ${index} ${"x".repeat(32)}`,
    );
    // Git truncates the lockfile, which sorts after README.md; the rendered input stays small.
    await writeFile(join(root, "README.md"), "reviewable change\n");
    await writeFile(join(root, "package-lock.json"), `${changedLines.join("\n")}\n`);
    await git("add", "README.md", "package-lock.json");
    await git("commit", "-m", "large changed diff");
    head = await git("rev-parse", "HEAD");
    const pipeline = await pipelineReview();
    expect(pipeline.kind).toBe("completed");
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([{ code: "diff-output-truncated", count: 1 }]),
    );
    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect(result).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
    expect(result.diagnostic).toEqual(expect.stringContaining("diff-output-truncated"));
    expect(result.diagnostic).toEqual(expect.stringContaining(pipeline.persisted.reviewId));
  });

  it("accepts a complete reference inventory beyond the excerpt budget", async () => {
    await writeFile(join(root, "popular.ts"), "export const popularValue = 1;\n");
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        writeFile(
          join(root, `consumer-${index}.ts`),
          "import { popularValue } from './popular.js';\nexport const value = popularValue;\n",
        ),
      ),
    );
    await git("add", ".");
    await git("commit", "-m", "add importers");
    await git("branch", "-f", "main", "HEAD");
    await writeFile(join(root, "popular.ts"), "export const popularValue = 2;\n");
    await git("add", "popular.ts");
    await git("commit", "-m", "change popular export");
    head = await git("rev-parse", "HEAD");

    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).not.toContainEqual(
      expect.objectContaining({ code: "impact-index-results-truncated" }),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      reason: "ready",
    });
  });

  it("accepts a long changed symbol when only bounded AST excerpts are truncated", async () => {
    const longFunction = `export function reviewFixture() {\n  const contextValue = 1;\n${"  // context padding\n".repeat(500)}  return contextValue;\n}\n`;
    await writeFile(join(root, "large-review.ts"), longFunction);
    await git("add", "large-review.ts");
    await git("commit", "-m", "add long review fixture");
    await git("branch", "-f", "main", "HEAD");
    await writeFile(
      join(root, "large-review.ts"),
      longFunction.replace("return contextValue", "return contextValue + 1"),
    );
    await git("add", "large-review.ts");
    await git("commit", "-m", "adjust long review fixture");
    head = await git("rev-parse", "HEAD");

    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([
        { code: "ast-symbol-truncated", count: 1 },
        { code: "render-ast-symbol-truncated", count: 1 },
      ]),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      reason: "ready",
    });
  });

  it("accepts shallow bounded file and symbol excerpts when the complete diff remains available", async () => {
    await writeFile(join(root, ".diffowl.yml"), "context:\n  depth: shallow\n");
    const notes = `${Array.from({ length: 90 }, (_, index) => `line ${index} ${"x".repeat(60)}`).join("\n")}\n`;
    const functions = Array.from(
      { length: 8 },
      (_, index) => `export function review${index}() {\n  return ${index};\n}\n`,
    ).join("");
    await writeFile(join(root, "notes.txt"), notes);
    await writeFile(join(root, "many-functions.ts"), functions);
    await git("add", ".diffowl.yml", "notes.txt", "many-functions.ts");
    await git("commit", "-m", "add shallow review fixtures");
    await git("branch", "-f", "main", "HEAD");
    const changedNotes = `${Array.from(
      { length: 90 },
      (_, index) => `line ${index} ${index < 50 ? "y" : "x"}${"x".repeat(59)}`,
    ).join("\n")}\n`;
    const changedFunctions = Array.from(
      { length: 8 },
      (_, index) => `export function review${index}() {\n  return ${index + 1};\n}\n`,
    ).join("");
    await writeFile(join(root, "notes.txt"), changedNotes);
    await writeFile(join(root, "many-functions.ts"), changedFunctions);
    await git("add", "notes.txt", "many-functions.ts");
    await git("commit", "-m", "change shallow review fixtures");
    head = await git("rev-parse", "HEAD");

    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([
        { code: "render-file-truncated", count: 1 },
        { code: "render-ast-symbol-omitted", count: 3 },
      ]),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      reason: "ready",
    });
  });

  it("keeps required unavailable changed input out of complete coverage", async () => {
    const largeInput = "context line\n".repeat(45_000);
    await writeFile(join(root, "large-input.ts"), largeInput);
    await git("add", "large-input.ts");
    await git("commit", "-m", "add large input fixture");
    await git("branch", "-f", "main", "HEAD");
    await writeFile(
      join(root, "large-input.ts"),
      largeInput.replace("context line", "updated line"),
    );
    await git("add", "large-input.ts");
    await git("commit", "-m", "update large input fixture");
    head = await git("rev-parse", "HEAD");
    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");

    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([{ code: "changed-file-unavailable", count: 1 }]),
    );
    expect(result).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
    expect(result.diagnostic).toEqual(expect.stringContaining("changed-file-unavailable"));
    expect(result.diagnostic).toEqual(expect.stringContaining(pipeline.persisted.reviewId));
  });

  describe("when Git does not print the whole change to a text file", () => {
    const lines = Array.from({ length: 400 }, (_, index) => `// line ${index}`);
    const large = `${lines.join("\n")}\n`;
    const changedLarge = large.replace("// line 200\n", "// CHANGED\n");

    async function commitBase(files: Record<string, string>) {
      for (const [path, content] of Object.entries(files))
        await writeFile(join(root, path), content);
      await git("add", ".");
      await git("commit", "-m", "add fixtures");
      await git("branch", "-f", "main", "HEAD");
    }

    async function reviewChange() {
      await git("add", ".");
      await git("commit", "-m", "change fixtures");
      const patch = await git("diff", "main", "HEAD");
      let context = "";
      const pipeline = await pipelineReview([], undefined, undefined, async (_, __, rendered) => {
        context = rendered ?? "";
      });
      if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
      const readiness = await getReadiness({ projectRoot: root, base: "main" });
      const report = await readFile(pipeline.reportPath, "utf8");
      return { patch, context, readiness, report };
    }

    it.each([
      {
        change: "a modified file marked -diff",
        attributes: "a.ts -diff\n",
        before: { "a.ts": large },
        after: { "a.ts": changedLarge },
      },
      {
        change: "an added file marked -diff",
        attributes: "a.ts -diff\n",
        before: {},
        after: { "a.ts": large },
      },
      {
        change: "a binary file replaced by text",
        attributes: "",
        before: { "a.ts": "\0binary\n" },
        after: { "a.ts": large },
      },
    ])("blocks $change until Git shows its hunks", async ({ attributes, before, after }) => {
      await commitBase({ ".gitattributes": attributes, ...before });
      for (const [path, content] of Object.entries(after))
        await writeFile(join(root, path), content);

      const { patch, context, readiness, report } = await reviewChange();
      expect(patch).toMatch(/^Binary files .* differ$/m);
      expect(context).not.toContain("the diff already shows the changed hunks");
      expect(report).toContain(`"a.ts"\` (Git's diff does not show the whole change`);
      expect(warnings).toEqual([
        expect.stringContaining(`"a.ts"\` (Git's diff does not show the whole change`),
      ]);
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
      expect(readiness.diagnostic).toContain("changed-file-unavailable=1");

      await mkdir(join(root, ".git", "info"), { recursive: true });
      await writeFile(join(root, ".git", "info", "attributes"), "a.ts diff\n");
      await pipelineReview();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
    });

    it("blocks a file that is renamed and edited", async () => {
      await commitBase({ ".gitattributes": "*.ts -diff\n", "a.ts": large });
      await git("mv", "a.ts", "b.ts");
      await writeFile(join(root, "b.ts"), changedLarge);

      const { patch, readiness } = await reviewChange();
      expect(patch).toContain("rename to b.ts");
      expect(patch).toContain("Binary files a/a.ts and b/b.ts differ");
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
    });

    it("blocks edits a textconv driver hides behind a mode change or rename", async () => {
      await git("config", "diff.constant.textconv", "echo same; :");
      await commitBase({
        ".gitattributes": "*.ts diff=constant\n",
        "mode.ts": large,
        "old.ts": `${large}// moved\n`,
      });
      await git("mv", "old.ts", "new.ts");
      await writeFile(join(root, "new.ts"), `${changedLarge}// moved\n`);
      await writeFile(join(root, "mode.ts"), changedLarge);
      await git("update-index", "--chmod=+x", "mode.ts");
      await chmod(join(root, "mode.ts"), 0o755);

      const { patch, readiness, report } = await reviewChange();
      expect(patch).toContain("new mode 100755");
      expect(patch).toContain("rename to new.ts");
      expect(patch).not.toMatch(/^(@@|Binary files) /m);
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
      expect(readiness.diagnostic).toContain("changed-file-unavailable=2");
      expect(report).toContain(`"mode.ts"\` (Git's diff does not show the whole change`);
      expect(report).toContain(`"new.ts"\` (Git's diff does not show the whole change`);
    });

    it.each([
      { driver: "drops a line", textconv: "sed /secret/d" },
      { driver: "rewrites a line", textconv: "sed s/eval.*/redacted/" },
    ])("blocks an edit when a textconv driver $driver", async ({ textconv }) => {
      await git("config", "diff.partial.textconv", textconv);
      await commitBase({ ".gitattributes": "*.ts diff=partial\n", "a.ts": large });
      await writeFile(join(root, "a.ts"), `${changedLarge}const secret = eval(input);\n`);

      const { patch, context, readiness, report } = await reviewChange();
      expect(patch).toContain("+// CHANGED");
      expect(context).toContain("+// CHANGED");
      expect(context).not.toContain("eval(input)");
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
      expect(report).toContain(`"a.ts"\` (Git's diff does not show the whole change`);
    });

    it("blocks an edit when GIT_CONFIG hides the textconv driver from git config", async () => {
      await git("config", "diff.partial.textconv", "sed /secret/d");
      await commitBase({ ".gitattributes": "*.ts diff=partial\n", "a.ts": large });
      await writeFile(join(root, "a.ts"), `${changedLarge}const secret = eval(input);\n`);
      // Only `git config` reads this variable, so `git diff` still runs the driver.
      const otherConfig = join(root, ".git", "other-config");
      await writeFile(otherConfig, "");
      vi.stubEnv("GIT_CONFIG", otherConfig);
      try {
        const { patch, readiness } = await reviewChange();
        expect(patch).not.toContain("eval(input)");
        expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("blocks only the file whose unconverted patch the output limit cut short", async () => {
      await git("config", "diff.partial.textconv", "sed /secret/d");
      await commitBase({
        ".gitattributes": "*.ts diff=partial\n*.lock diff=partial\n",
        "b.ts": large,
        "z.ts": large,
        "zz.ts": `${large}// moved\n`,
      });
      await writeFile(join(root, "b.ts"), changedLarge);
      await git("mv", "zz.ts", "zzz.ts");
      await writeFile(
        join(root, "z.ts"),
        `${large.replace("// line 20\n", "// CHANGED\n")}const secret = eval(input);\n`,
      );
      // An excluded file fills the unconverted diff, so the output limit falls inside the second
      // hunk header of z.ts. What remains of that patch equals the driver's version.
      const cut = 32 * 1024 * 1024 - 8;
      const fillTo = async (padding: number) => {
        const filler = `// secret ${"x".repeat(989)}\n`.repeat(33_000);
        await writeFile(join(root, "a.lock"), `${filler}// secret ${"x".repeat(padding)}\n`);
        await git("add", ".");
        const raw = await git("diff", "--cached", "--stat", "--patch", "--no-textconv", "main");
        return raw.indexOf("\n@@", raw.lastIndexOf("+// CHANGED"));
      };
      expect(await fillTo(cut - (await fillTo(0)))).toBe(cut);

      const { context, readiness } = await reviewChange();
      expect(context).toContain("+// CHANGED");
      expect(context).not.toContain("eval(input)");
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
      expect(readiness.diagnostic).toContain("changed-file-unavailable=1");
    });

    it("accepts other files when a driver shrinks a diff beyond the review limit", async () => {
      await git("config", "diff.partial.textconv", "sed /secret/d");
      await commitBase({ ".gitattributes": "*.lock diff=partial\n", "z.ts": large });
      await writeFile(join(root, "a.lock"), `// secret ${"x".repeat(3 * 1024 * 1024)}\n`);
      await writeFile(join(root, "z.ts"), changedLarge);

      const { context, readiness } = await reviewChange();
      expect(context).toContain("+// CHANGED");
      expect(readiness).toMatchObject({ result: "ready", reason: "ready" });
    });

    it("accepts files a textconv driver leaves alone or that are shown in full", async () => {
      await git("config", "diff.partial.textconv", "sed /secret/d");
      await commitBase({
        ".gitattributes": "*.ts diff=partial\n",
        "large.ts": large,
        "small.ts": "export const small = 1;\n",
      });
      await writeFile(join(root, "large.ts"), changedLarge);
      await writeFile(join(root, "small.ts"), "export const small = 2;\nconst secret = 1;\n");

      const { patch, context, readiness } = await reviewChange();
      expect(patch).not.toContain("const secret");
      expect(context).toContain("const secret = 1;");
      expect(context).toContain("+// CHANGED");
      expect(readiness).toMatchObject({ result: "ready", reason: "ready" });
    });

    it("names a file that is also too large to read", async () => {
      const huge = "// line\n".repeat(80_000);
      await commitBase({ ".gitattributes": "*.ts -diff\n", "huge.ts": huge });
      await writeFile(join(root, "huge.ts"), `${huge}// changed\n`);

      const { readiness, report } = await reviewChange();
      expect(report).toContain('"huge.ts"` (file too large for context');
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
    });

    it("accepts changes that are complete without hunks", async () => {
      await commitBase({
        ".gitattributes": "*.ts -diff\n",
        "renamed.ts": large,
        "mode.ts": changedLarge,
        "small.ts": "export const small = 1;\n",
        "emptied.ts": `${large}// emptied\n`,
      });
      await git("mv", "renamed.ts", "moved.ts");
      await git("update-index", "--chmod=+x", "mode.ts");
      await chmod(join(root, "mode.ts"), 0o755);
      await writeFile(join(root, "small.ts"), "export const small = 2;\n");
      await writeFile(join(root, "emptied.ts"), "");
      await writeFile(join(root, "empty.ts"), "");

      const { patch, context, readiness } = await reviewChange();
      expect(patch).toContain("rename to moved.ts");
      expect(patch).toContain("new mode 100755");
      expect(patch).toContain("Binary files a/small.ts and b/small.ts differ");
      expect(context).toContain("export const small = 2;");
      expect(readiness).toMatchObject({ result: "ready", reason: "ready" });
    });
  });

  // Real image headers contain a NUL within the first few bytes.
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const largeGif = Buffer.concat([Buffer.from("GIF89a\0"), Buffer.alloc(600 * 1024, 0x55)]);

  it("covers binary files alongside code and records that their contents were not reviewed", async () => {
    await writeFile(join(root, "og-image.png"), png);
    await writeFile(join(root, "demo.gif"), largeGif);
    await git("add", ".");
    await git("commit", "-m", "add images");
    head = await git("rev-parse", "HEAD");

    let prompt = "";
    const pipeline = await pipelineReview([], undefined, root, async (_, __, context = "") => {
      prompt = context;
    });
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: pipeline.persisted.reviewId },
    });

    expect(prompt).toContain("+export const price = 12;");
    for (const path of ["og-image.png", "demo.gif"]) {
      expect(prompt).toContain(
        `### File Context: ${path}\nStatus: added; additions: 0; deletions: 0\n\n_Binary file: raw contents not shown._`,
      );
    }
    expect(await readFile(pipeline.reportPath, "utf8")).toContain(
      'Raw binary contents were not reviewed: `"demo.gif"`, `"og-image.png"`',
    );
  });

  it("exempts binary files but blocks hidden text changes in the same review", async () => {
    await git("config", "diff.word.textconv", "echo converted; cksum <");
    await writeFile(join(root, ".gitattributes"), "*.docx diff=word\na.ts -diff\n");
    await writeFile(join(root, "og-image.png"), png);
    await writeFile(join(root, "guide.docx"), Buffer.from("PK\x03\x04\0\0", "latin1"));
    await writeFile(join(root, "a.ts"), "// line\n".repeat(400));
    await git("add", ".");
    await git("commit", "-m", "add image, document, and hidden source");
    head = await git("rev-parse", "HEAD");

    let prompt = "";
    const pipeline = await pipelineReview([], undefined, root, async (_, __, context = "") => {
      prompt = context;
    });
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect(prompt).toContain("+converted");
    const report = await readFile(pipeline.reportPath, "utf8");
    expect(report).toContain(
      'Raw binary contents were not reviewed: `"guide.docx"`, `"og-image.png"`',
    );
    expect(warnings).toEqual([
      expect.stringMatching(/^Changed files this review could not cover: `"a\.ts"` \([^`]*\)$/),
    ]);
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toContainEqual({
      code: "changed-file-unavailable",
      count: 1,
    });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "not-ready",
      reason: "incomplete-coverage",
    });
  });

  it("keeps a changed runnable binary out of complete coverage when an image is exempt", async () => {
    await writeFile(join(root, "og-image.png"), png);
    await writeFile(join(root, "parser.wasm"), Buffer.from("\0asm\x01\0\0\0", "latin1"));
    await git("add", ".");
    await git("commit", "-m", "add image and module");
    head = await git("rev-parse", "HEAD");
    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");

    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toContainEqual({
      code: "changed-file-unavailable",
      count: 1,
    });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "not-ready",
      reason: "incomplete-coverage",
    });
  });

  it("covers a branch that only modifies, moves, and deletes binary files", async () => {
    for (const name of ["modified.png", "moved.png", "deleted.png"]) {
      await writeFile(join(root, name), Buffer.concat([png, Buffer.from(name)]));
    }
    await git("add", ".");
    await git("commit", "-m", "add images");
    await git("branch", "-f", "main", "HEAD");
    await writeFile(join(root, "modified.png"), largeGif);
    await git("mv", "moved.png", "renamed.png");
    await git("rm", "deleted.png");
    await git("commit", "-am", "change images");
    head = await git("rev-parse", "HEAD");

    let prompt = "";
    const pipeline = await pipelineReview([], undefined, root, async (_, __, context = "") => {
      prompt = context;
    });
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
    });
    for (const path of ["modified.png", "renamed.png", "deleted.png"]) {
      expect(prompt).toContain(`### File Context: ${path}`);
    }
    expect(await readFile(pipeline.reportPath, "utf8")).toContain(
      'Raw binary contents were not reviewed: `"modified.png"`, `"renamed.png"`',
    );
  });

  it.each([
    ["UTF-16 text", "notes.txt", Buffer.from("\ufeffDrop the users table.\n", "utf16le")],
    ["UTF-16 text without a byte-order mark", "plain.txt", Buffer.from("Drop it.\n", "utf16le")],
    ["a shell script containing a NUL byte", "deploy.sh", Buffer.from("# \0\nrm -rf build\n")],
    ["a build file containing a NUL byte", "Makefile", Buffer.from("all:\n\techo \0\n")],
    [
      "a file that Git shows as text despite a late NUL byte",
      "late.pdf",
      Buffer.from(`${"text\n".repeat(2_000)}\0`),
    ],
    ["source code containing a NUL byte", "query.ts", Buffer.from('export const q = "\0";\n')],
    [
      "oversized source code containing a NUL byte",
      "large.ts",
      Buffer.from(`export const q = "\0";\n${"// padding\n".repeat(60_000)}`),
    ],
  ])("keeps %s out of complete coverage", async (_, path, content) => {
    await writeFile(join(root, path), content);
    await git("add", ".");
    await git("commit", "-m", "add unreadable text");
    head = await git("rev-parse", "HEAD");
    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");

    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toContainEqual({
      code: "changed-file-unavailable",
      count: 1,
    });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "not-ready",
      reason: "incomplete-coverage",
    });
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
    head = await git("rev-parse", "HEAD");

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

  describe("branch policy changes", () => {
    const person = (answer: boolean): PolicyConfirmationIo => ({
      interactive: true,
      confirm: async () => answer,
    });
    const acknowledge = () => acceptPolicyChange({ projectRoot: root, base: "main" }, person(true));
    async function commitPolicy(yaml: string, message = "change review policy") {
      await writeFile(join(root, ".diffowl.yml"), yaml);
      await git("add", ".diffowl.yml");
      await git("commit", "-m", message);
      head = await git("rev-parse", "HEAD");
    }

    it("does not report ready when the branch loosened review policy relative to its base", async () => {
      await commitPolicy('exclude:\n  - "**/*"\n');
      await reviewBranch();
      const result = await getReadiness({ projectRoot: root, base: "main" });
      expect(result).toMatchObject({
        result: "not-ready",
        reason: "policy-changed-on-branch",
        exit_code: 1,
        next_action: "acknowledge-policy-change",
        policy_change: { acknowledged: false },
      });
      expect(Object.keys(result.policy_change!).sort()).toEqual([
        "acknowledged",
        "base_policy_sha256",
      ]);
      expect(result.policy_change?.base_policy_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(result.policy_change?.base_policy_sha256).not.toBe(result.policy_sha256);
      expect(result.diagnostic).toContain(result.policy_change!.base_policy_sha256);
      expect(result.diagnostic).toContain(result.policy_sha256);
      expect(result.diagnostic).toContain(`diffowl policy accept --base ${base}.`);
      const withDepth = await getReadiness({ projectRoot: root, base: "main", depth: "default" });
      expect(withDepth.policy_change).not.toBeNull();
      expect(withDepth.policy_change!.base_policy_sha256).toBe(
        result.policy_change!.base_policy_sha256,
      );
      expect(withDepth.diagnostic).toContain(
        `diffowl policy accept --base ${base} --depth default.`,
      );
      expect(await readdir(join(root, ".diffowl"))).not.toContain("policy-acknowledgements.json");
    });

    it("becomes ready only after a person accepts the exact base and branch policy", async () => {
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "policy-changed-on-branch",
      });
      expect(await acknowledge()).toMatchObject({ kind: "accepted" });
      const ready = await getReadiness({ projectRoot: root, base: "main" });
      expect(ready).toMatchObject({
        result: "ready",
        reason: "ready",
        diagnostic: null,
        policy_change: { acknowledged: true },
      });
    });

    it("refuses to acknowledge without a terminal and records nothing when declined", async () => {
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      expect(
        await acceptPolicyChange(
          { projectRoot: root, base: "main" },
          { ...person(true), interactive: false },
        ),
      ).toEqual({ kind: "not-interactive" });
      expect(
        await acceptPolicyChange({ projectRoot: root, base: "main" }, person(false)),
      ).toMatchObject({ kind: "declined" });
      expect(await readdir(join(root, ".diffowl"))).not.toContain("policy-acknowledgements.json");
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "policy-changed-on-branch",
      });
    });

    it("invalidates the acknowledgement when the policy is edited again", async () => {
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      await acknowledge();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
      await commitPolicy("min_confidence: low\nskip_doc_only: true\n", "loosen further");
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "policy-changed-on-branch",
        policy_change: { acknowledged: false },
      });
      await acknowledge();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
    });

    it("compares against the policy committed at the base, including a branch that removes it", async () => {
      await git("checkout", "main");
      await writeFile(
        join(root, ".diffowl.yml"),
        'exclude:\n  - "**/*.md"\nrules:\n  - Check money math.\n',
      );
      await git("add", ".diffowl.yml");
      await git("commit", "-m", "base policy");
      await git("checkout", "feature");
      await git("rebase", "main");
      base = await git("rev-parse", "main");
      head = await git("rev-parse", "HEAD");
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
        policy_change: null,
      });
      await git("rm", ".diffowl.yml");
      await git("commit", "-m", "drop the policy");
      head = await git("rev-parse", "HEAD");
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "policy-changed-on-branch",
      });
    });

    it("ignores config edits that do not alter the effective review policy", async () => {
      await commitPolicy("# tuned locally\ntimeout: 900\nmin_confidence: medium\n");
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
        policy_change: null,
      });
      expect(await acknowledge()).toEqual({ kind: "unchanged" });
    });

    it("treats an unparseable base policy as a distinct policy that a person can acknowledge", async () => {
      await git("checkout", "main");
      await writeFile(join(root, ".diffowl.yml"), "min_confidence: sometimes\n");
      await git("add", ".diffowl.yml");
      await git("commit", "-m", "broken base policy");
      await git("checkout", "feature");
      await git("rebase", "main");
      base = await git("rev-parse", "main");
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      const result = await getReadiness({ projectRoot: root, base: "main" });
      expect(result).toMatchObject({
        result: "not-ready",
        reason: "policy-changed-on-branch",
        policy_change: {
          base_policy_sha256: expect.stringMatching(/^invalid:[0-9a-f]{64}$/),
          acknowledged: false,
        },
      });
      expect(await acknowledge()).toMatchObject({ kind: "accepted" });
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
    });

    it("compares against the config the invocation directory would use at the base, not the project root's", async () => {
      await git("checkout", "main");
      await mkdir(join(root, "pkg"));
      await writeFile(join(root, ".diffowl.yml"), "min_confidence: low\n");
      await writeFile(join(root, "pkg", ".diffowl.yml"), "min_confidence: high\n");
      await writeFile(join(root, "pkg", "keep.txt"), "x\n");
      await git("add", ".");
      await git("commit", "-m", "loose root, strict package");
      await git("checkout", "feature");
      await git("rebase", "main");
      await git("rm", "pkg/.diffowl.yml");
      await git("commit", "-m", "drop the strict package policy");
      // Running from pkg now resolves the project root to the repository root.
      const result = await getReadiness({
        projectRoot: root,
        cwd: join(root, "pkg"),
        base: "main",
      });
      expect(result).toMatchObject({ policy_change: { acknowledged: false } });
      expect(result.policy_change?.base_policy_sha256).not.toBe(result.policy_sha256);
    });

    it("matches directory names literally when reading the base config", async () => {
      await git("checkout", "main");
      await mkdir(join(root, "pkg1"));
      await writeFile(join(root, "pkg1", ".diffowl.yml"), "min_confidence: high\n");
      await git("add", ".");
      await git("commit", "-m", "sibling package policy");
      await git("checkout", "feature");
      await git("rebase", "main");
      await mkdir(join(root, "pkg[1]"));
      await writeFile(join(root, "pkg[1]", ".diffowl.yml"), "timeout: 300\n");
      await git("add", ".");
      await git("commit", "-m", "new package with unrelated glob-like name");
      expect(await getReadiness({ projectRoot: join(root, "pkg[1]"), base: "main" })).toMatchObject(
        { policy_change: null },
      );
    });

    it("shows a person only the changed fields, named as in .diffowl.yml", async () => {
      await commitPolicy("min_confidence: low\nskip_doc_only: true\n");
      let shown: unknown;
      await acceptPolicyChange(
        { projectRoot: root, base: "main" },
        {
          interactive: true,
          confirm: async (change) => {
            shown = change.differences;
            return false;
          },
        },
      );
      expect(shown).toEqual([
        { field: "min_confidence", base: "medium", branch: "low" },
        { field: "skip_doc_only", base: false, branch: true },
      ]);
    });

    it("flags a review focus added on the branch and shows it as a change from none", async () => {
      await commitPolicy("focus: [security]\n");
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "policy-changed-on-branch",
      });
      let shown: unknown;
      await acceptPolicyChange(
        { projectRoot: root, base: "main" },
        {
          interactive: true,
          confirm: async (change) => {
            shown = change.differences;
            return false;
          },
        },
      );
      expect(shown).toEqual([{ field: "focus", base: [], branch: ["security"] }]);
    });

    async function mainChangesPolicy(yaml: string) {
      await git("checkout", "main");
      await writeFile(join(root, ".diffowl.yml"), yaml);
      await git("add", ".diffowl.yml");
      await git("commit", "-m", "main changes review policy");
      await git("checkout", "feature");
      base = await git("rev-parse", "main");
    }

    it("does not flag an un-rebased branch when only main changed policy after the split", async () => {
      const splitPoint = base;
      await mainChangesPolicy("min_confidence: high\n");
      await reviewBranch();
      const result = await getReadiness({ projectRoot: root, base: "main" });
      expect(result.target).toMatchObject({ base_commit: base, merge_base_commit: splitPoint });
      expect(result).toMatchObject({ result: "ready", policy_change: null });
      expect(await acknowledge()).toEqual({ kind: "unchanged" });
    });

    it("flags a branch policy edit against the merge base, and accepting it there makes the branch ready", async () => {
      const splitPoint = base;
      await mainChangesPolicy("min_confidence: high\n");
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      const result = await getReadiness({ projectRoot: root, base: "main" });
      expect(result).toMatchObject({
        reason: "policy-changed-on-branch",
        policy_change: { acknowledged: false },
      });
      expect(result.diagnostic).toContain("merge base");
      expect(result.diagnostic).toContain(`diffowl policy accept --base ${base}.`);
      const accepted = await acknowledge();
      expect(accepted).toMatchObject({
        kind: "accepted",
        change: {
          merge_base_commit: splitPoint,
          differences: [{ field: "min_confidence", base: "medium", branch: "low" }],
        },
      });
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
        policy_change: { acknowledged: true },
      });
    });

    it("fails visibly on both paths when the base shares no history with the branch", async () => {
      await commitPolicy("min_confidence: low\n");
      await git("checkout", "--orphan", "unrelated");
      await git("commit", "-m", "unrelated root");
      await git("checkout", "feature");
      expect(await getReadiness({ projectRoot: root, base: "unrelated" })).toMatchObject({
        reason: "operational-error",
      });
      await expect(
        acceptPolicyChange({ projectRoot: root, base: "unrelated" }, person(true)),
      ).rejects.toThrow(/merge-base/);
      expect(await readdir(join(root, ".diffowl")).catch(() => [])).not.toContain(
        "policy-acknowledgements.json",
      );
    });

    it("keeps an acknowledgement when the base commit moves but both policies are unchanged", async () => {
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      await acknowledge();
      await git("checkout", "main");
      await writeFile(join(root, "other.txt"), "unrelated\n");
      await git("add", "other.txt");
      await git("commit", "-m", "unrelated base movement");
      await git("checkout", "feature");
      await git("rebase", "main");
      base = await git("rev-parse", "main");
      head = await git("rev-parse", "HEAD");
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
        policy_change: { acknowledged: true },
      });
    });

    it("walks up from a subdirectory project root to the base's nearest config", async () => {
      await git("checkout", "main");
      await writeFile(join(root, ".diffowl.yml"), "rules:\n  - Check money math.\n");
      await mkdir(join(root, "sub"));
      await writeFile(join(root, "sub", "keep.txt"), "x\n");
      await git("add", ".");
      await git("commit", "-m", "strict root policy");
      await git("checkout", "feature");
      await git("rebase", "main");
      // A nested config that restates the defaults hides the strict root policy from this project root.
      await writeFile(join(root, "sub", ".diffowl.yml"), "timeout: 300\n");
      await git("add", ".");
      await git("commit", "-m", "nested policy");
      expect(await getReadiness({ projectRoot: join(root, "sub"), base: "main" })).toMatchObject({
        policy_change: { acknowledged: false },
      });
      // Deleting the root config while running from a subdirectory is still compared with the base's root config.
      await git("rm", "sub/.diffowl.yml", ".diffowl.yml");
      await git("commit", "-m", "drop all policy");
      expect(await getReadiness({ projectRoot: join(root, "sub"), base: "main" })).toMatchObject({
        policy_change: { acknowledged: false },
      });
    });

    it("treats a flag-selected depth that differs from the base's configured depth as a policy change", async () => {
      await reviewBranch();
      expect(
        await getReadiness({ projectRoot: root, base: "main", depth: "shallow" }),
      ).toMatchObject({
        policy_change: { acknowledged: false },
      });
    });

    it("keeps higher-priority reasons and still reports the policy change", async () => {
      await commitPolicy("min_confidence: low\n");
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "missing-review",
        policy_change: { acknowledged: false },
      });
    });
  });

  it("rejects moved bases, rewritten heads, and changed review policy", async () => {
    await reviewBranch();
    await git("branch", "other-base", "HEAD");
    expect(await getReadiness({ projectRoot: root, base: "other-base" })).toMatchObject({
      reason: "incompatible-lineage",
    });
    expect(await getReadiness({ projectRoot: root, base: "main", depth: "shallow" })).toMatchObject(
      { reason: "incompatible-policy" },
    );
    await git("commit", "--amend", "-m", "rewritten change");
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
