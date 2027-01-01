import { chmod, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { describe, expect, it, vi } from "vitest";
import { renderReadiness } from "../output/readiness.js";
import { z } from "zod";
import { fixFinding } from "../state/lifecycle.js";
import { closeStateDatabase, openStateDatabase } from "../state/db.js";
import { getReviewById } from "../state/repositories/reviews.js";
import { getReviewOperationById } from "../state/repositories/review-operations.js";
import { startReviewExecutionJournal } from "../state/review-execution-journal.js";
import { createReviewExecutionTelemetry } from "./execution-telemetry.js";
import {
  createFailedReviewExecutionProvenance,
  createSingleReviewAssignment,
} from "./provenance.js";
import { getReadiness } from "./readiness.js";
import type { ReviewFinding } from "./types.js";
import {
  base,
  git,
  head,
  pipelineReview,
  recordBase,
  recordHead,
  reviewBranch,
  reviewCommit,
  root,
  useReadinessRepository,
} from "./readiness.test-support.js";

const lines = (count: number, edits: Record<number, string> = {}) =>
  Array.from({ length: count }, (_, index) => `${edits[index + 1] ?? `line ${index + 1}`}\n`).join(
    "",
  );

type Rewrite = () => Promise<string | void>;

const readiness = (ref = "main") => getReadiness({ projectRoot: root, base: ref });

async function commit(files: Record<string, string | null>, message: string, ...options: string[]) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) await rm(join(root, path));
    else await writeFile(join(root, path), content);
  }
  await git("add", "--all");
  await git("commit", "-m", message, ...options);
  await recordHead();
}

/** Puts a 40-line file on main and starts a feature branch that edits its line 5 and adds a file. */
async function startFeature() {
  await git("checkout", "main");
  await commit({ "list.ts": lines(40) }, "add list");
  await recordBase();
  await git("checkout", "-B", "feature");
  await commit({ "list.ts": lines(40, { 5: "five" }), "feature.ts": "feature\n" }, "feature");
}

async function moveMain(files: Record<string, string | null>) {
  await git("checkout", "main");
  await commit(files, "main moves");
  await recordBase();
  await git("checkout", "feature");
  await recordHead();
}

async function rebase() {
  await git("rebase", "main");
  await recordHead();
}

async function expectReplayed(reviewId: string) {
  expect(await readiness()).toMatchObject({
    result: "ready",
    coverage: { checkpoint_review_id: reviewId, uncovered_commits: [] },
  });
}

const needsReview = { result: "not-ready", next_action: "review-branch" };

/** An earlier review does not count, and a new one is always enough. */
async function expectWithheld(cause: string) {
  await recordHead();
  const result = await readiness();
  expect(result).toMatchObject({ ...needsReview, reason: "incompatible-lineage" });
  expect(result.diagnostic).toContain(cause);
  await expectReplayed(await reviewBranch());
}

describe("review readiness", () => {
  useReadinessRepository();

  describe("a branch review whose exact change is still the branch's change", () => {
    it.each<[string, Rewrite]>([
      ["a reworded commit", () => git("commit", "--amend", "-m", "reworded")],
      [
        "a squash",
        async () => {
          await git("reset", "--soft", base);
          await git("commit", "-m", "squashed");
        },
      ],
      ["a base that moved without the branch", () => moveMain({ "other.ts": "other\n" })],
      [
        "a rebase over an edit elsewhere in the same file",
        async () => {
          await moveMain({ "list.ts": lines(40, { 30: "thirty" }) });
          await git("rebase", "main");
        },
      ],
      [
        "a rebase over a rename of the edited file",
        async () => {
          await moveMain({ "list.ts": null, "renamed.ts": lines(40) });
          await git("rebase", "main");
        },
      ],
      [
        "a merge of an older commit of the base",
        async () => {
          await moveMain({ "other.ts": "other\n" });
          await git("merge", "--no-edit", "main");
          await moveMain({ "later.ts": "later\n" });
        },
      ],
      [
        "an amend followed by a merge of the base",
        async () => {
          await git("commit", "--amend", "-m", "reworded");
          await moveMain({ "other.ts": "other\n" });
          await git("merge", "--no-edit", "main");
        },
      ],
      [
        "an experiment that was reverted",
        async () => {
          await commit({ "list.ts": lines(40, { 5: "five", 9: "nine" }) }, "experiment");
          await git("revert", "--no-edit", "HEAD");
        },
      ],
      [
        "a change to a file that the review policy excludes",
        () => commit({ "yarn.lock": "lock\n" }, "update lockfile", "--amend"),
      ],
    ])("still covers it after %s", async (_, rewrite) => {
      await startFeature();
      const reviewId = await reviewBranch();
      await rewrite();
      await recordHead();
      await expectReplayed(reviewId);
    });

    it("still covers it after a rebase that conflicts only in an excluded file", async () => {
      await startFeature();
      await commit({ "yarn.lock": "branch\n" }, "branch lockfile", "--amend");
      const reviewId = await reviewBranch();
      await moveMain({ "yarn.lock": "main\n" });
      await expect(git("rebase", "main")).rejects.toThrow();
      await commit({ "yarn.lock": "resolved\n" }, "resolved");
      await expectReplayed(reviewId);
    });

    it("still covers it after a rebase over a rename of the only edited file", async () => {
      await startFeature();
      await git("rm", "--quiet", "feature.ts");
      await git("commit", "--amend", "--no-edit");
      await recordHead();
      const reviewId = await reviewBranch();
      await moveMain({ "list.ts": null, "renamed.ts": lines(40) });
      await rebase();
      await expectReplayed(reviewId);
    });

    it("says what the review read when that differs from the queried commits", async () => {
      await startFeature();
      await reviewBranch();
      const reviewed = { base_commit: base, merge_base_commit: base, head_commit: head };
      expect((await readiness()).coverage).not.toHaveProperty("replayed_from");
      await moveMain({ "other.ts": "other\n" });
      expect((await readiness()).coverage).toMatchObject({ replayed_from: reviewed });
      await rebase();
      const result = await readiness();
      expect(result.coverage).toMatchObject({ replayed_from: reviewed });
      expect(renderReadiness(result)).toContain(
        `read ${reviewed.head_commit.slice(0, 12)} against base ${reviewed.base_commit.slice(0, 12)}`,
      );
      expect(renderReadiness(result)).toContain("newer base code");
    });

    it("does not mention newer base code after a reword", async () => {
      await startFeature();
      await reviewBranch();
      await git("commit", "--amend", "-m", "reworded");
      const result = await readiness();
      expect(result.coverage).toMatchObject({ replayed_from: { head_commit: head } });
      expect(renderReadiness(result)).not.toContain("newer base code");
    });

    it("covers a stacked branch once its parent lands on the base", async () => {
      await startFeature();
      await commit({ "child.ts": "child\n" }, "child");
      const reviewId = await reviewBranch();
      await git("checkout", "main");
      await commit(
        { "list.ts": lines(40, { 5: "five" }), "feature.ts": "feature\n" },
        "squash-merge the parent",
      );
      await recordBase();
      await git("checkout", "feature");
      await rebase();
      await expectReplayed(reviewId);
    });

    it("still covers a reworded commit from before a merge of the base", async () => {
      await startFeature();
      const reviewId = await reviewBranch();
      await git("commit", "--amend", "-m", "reworded");
      await commit({ "second.ts": "second\n" }, "second");
      await reviewCommit(head);
      await moveMain({ "other.ts": "other\n" });
      await git("merge", "--no-edit", "main");
      await expectReplayed(reviewId);
    });

    it("asks only for the repair that follows a rebase", async () => {
      await startFeature();
      const reviewId = await reviewBranch();
      await moveMain({ "other.ts": "other\n" });
      await rebase();
      await commit({ "list.ts": lines(40, { 5: "FIVE" }), "other.ts": "repair\n" }, "repair");
      expect(await readiness()).toMatchObject({
        reason: "stale-coverage",
        coverage: { checkpoint_review_id: reviewId, uncovered_commits: [head] },
      });
      const repair = await reviewCommit(head);
      expect(await readiness()).toMatchObject({
        result: "ready",
        coverage: { checkpoint_review_id: reviewId, repair_review_ids: [repair] },
      });
    });
  });

  describe("a branch whose change is not exactly what a review read", () => {
    it.each<[string, Rewrite]>([
      [
        "an amend that edits it",
        () => commit({ "list.ts": lines(40, { 5: "5" }) }, "edited", "--amend"),
      ],
      [
        "a rebase that adds an edit",
        async () => {
          await moveMain({ "other.ts": "other\n" });
          await git("rebase", "main");
          await commit({ "other.ts": "edited\n" }, "slipped in", "--amend");
        },
      ],
      [
        "a mode change",
        async () => {
          await chmod(join(root, "list.ts"), 0o755);
          await git("update-index", "--chmod=+x", "list.ts");
          await git("commit", "--amend", "--no-edit");
        },
      ],
      [
        "a conflicted rebase that kept the branch's version",
        async () => {
          await moveMain({ "list.ts": lines(40, { 5: "main's five" }) });
          await git("rebase", "main").catch(() => undefined);
          await commit({ "list.ts": lines(40, { 5: "five" }) }, "resolved");
        },
      ],
      [
        "a conflicted rebase that kept the base's version of one file",
        async () => {
          await commit({ "kept.ts": "kept\n" }, "second file", "--amend");
          await reviewBranch();
          await moveMain({ "list.ts": lines(40, { 5: "main's five" }) });
          await git("rebase", "main").catch(() => undefined);
          await commit({ "list.ts": lines(40, { 5: "main's five" }) }, "resolved");
        },
      ],
    ])("needs a new review after %s", async (_, rewrite) => {
      await startFeature();
      await reviewBranch();
      await rewrite();
      // `commit` left a rebase in progress when there was a conflict.
      await git("rebase", "--quit").catch(() => undefined);
      await git("checkout", "-B", "feature");
      await recordHead();
      expect(await readiness()).toMatchObject({
        ...needsReview,
        reason: "incompatible-lineage",
        coverage: { checkpoint_review_id: null },
      });
    });

    it("needs one when the branch removes what its landed parent added", async () => {
      // The review compared the branch with the old base, so it never saw the guard go.
      await git("checkout", "main");
      await commit({ "list.ts": lines(40) }, "add list");
      await recordBase();
      await git("checkout", "-B", "feature");
      await commit({ "list.ts": `guard\n${lines(40)}` }, "add guard");
      const parent = head;
      await commit({ "list.ts": lines(40), "child.ts": "child\n" }, "remove guard");
      await reviewBranch();
      await git("branch", "-f", "main", parent);
      expect(await readiness()).toMatchObject(needsReview);
    });

    it.each(["pkg/list.ts", "other/list.ts"])(
      "needs one for a conflict in %s when the project is a subdirectory",
      async (path) => {
        const project = join(root, "pkg");
        await git("checkout", "main");
        await mkdir(join(root, "other"));
        await mkdir(project);
        await writeFile(join(project, ".diffowl.yml"), "");
        await commit({ "pkg/list.ts": lines(40), "other/list.ts": lines(40) }, "add packages");
        await recordBase();
        await git("checkout", "-B", "feature");
        const edited = lines(40, { 5: "five" });
        await commit({ [path]: edited }, "edit");
        await reviewBranch();
        // A project in a subdirectory keeps its own state.
        await cp(join(root, ".diffowl"), join(project, ".diffowl"), { recursive: true });
        const query = () => getReadiness({ projectRoot: project, base: "main" });
        expect(await query()).toMatchObject({ result: "ready" });
        await moveMain({ [path]: null });
        await expect(git("rebase", "main")).rejects.toThrow();
        await mkdir(dirname(join(root, path)), { recursive: true });
        await commit({ [path]: edited }, "keep the edited file");
        expect(await query()).toMatchObject({ ...needsReview, reason: "incompatible-lineage" });
      },
    );

    it("needs one for a conflict that Git reports without naming a file", async () => {
      await git("checkout", "main");
      const names = ["a", "b", "c", "d"];
      await mkdir(join(root, "dir"));
      await commit(
        Object.fromEntries(names.map((name) => [`dir/${name}.ts`, lines(20, { 1: name })])),
        "add directory",
      );
      await recordBase();
      await git("checkout", "-B", "feature");
      // Git lists only the lockfile as conflicted, which the review policy excludes.
      await commit({ "dir/new.ts": "new\n", "yarn.lock": "branch\n" }, "add a file");
      await reviewBranch();
      await git("checkout", "main");
      await writeFile(join(root, "yarn.lock"), "main\n");
      await git("add", "yarn.lock");
      await mkdir(join(root, "x"));
      await mkdir(join(root, "y"));
      for (const [index, name] of names.entries())
        await git("mv", `dir/${name}.ts`, index < 2 ? "x" : "y");
      await git("commit", "-m", "split the directory");
      await recordBase();
      await git("checkout", "-B", "feature", "main");
      await mkdir(join(root, "dir"), { recursive: true });
      await commit({ "dir/new.ts": "new\n" }, "add a file");
      expect(await readiness()).toMatchObject(needsReview);
    });

    it("needs one when the base brings a file that the review skipped into scope", async () => {
      await git("checkout", "main");
      await mkdir(join(root, "dist"));
      await commit({ "dist/tool.ts": lines(40) }, "add a build output");
      await recordBase();
      await git("checkout", "-B", "feature");
      await commit({ "dist/tool.ts": lines(40, { 5: "five" }), "new.ts": "new\n" }, "feature");
      await reviewBranch();
      await moveMain({ "dist/tool.ts": null, "tool.ts": lines(40) });
      await rebase();
      expect(await git("diff", "--name-only", "main")).toBe("new.ts\ntool.ts");
      expect(await readiness()).toMatchObject(needsReview);
    });

    it("needs one for a skipped file in scope when the branch and the base delete another", async () => {
      await git("checkout", "main");
      await mkdir(join(root, "dist"));
      await commit({ "dist/tool.ts": lines(40), "old.ts": "old\n" }, "add files");
      await recordBase();
      await git("checkout", "-B", "feature");
      await commit(
        { "dist/tool.ts": lines(40, { 5: "five" }), "old.ts": null, "new.ts": "new\n" },
        "feature",
      );
      await reviewBranch();
      await moveMain({ "dist/tool.ts": null, "tool.ts": lines(40), "old.ts": null });
      await rebase();
      expect(await git("diff", "--name-only", "main")).toBe("new.ts\ntool.ts");
      expect(await readiness()).toMatchObject(needsReview);
    });

    it("needs one when the review started partway through the branch", async () => {
      await startFeature();
      await commit({ "second.ts": "second\n" }, "second");
      const start = await git("rev-parse", "HEAD~1");
      const main = base;
      await git("branch", "-f", "main", start);
      await recordBase();
      await reviewBranch();
      await git("branch", "-f", "main", main);
      await git("commit", "--amend", "-m", "reworded");
      expect(await readiness()).toMatchObject(needsReview);
    });

    it("earns nothing from another branch's review when it has no change to review", async () => {
      await startFeature();
      await reviewBranch();
      await git("checkout", "main");
      await git("merge", "--squash", "feature");
      await git("commit", "-m", "land feature");
      await git("checkout", "-b", "next");
      expect(await readiness()).toMatchObject(needsReview);
      await commit({ "yarn.lock": "lock\n" }, "only an excluded file");
      expect(await readiness()).toMatchObject(needsReview);
      await commit({ "list.ts": lines(40, { 9: "nine" }) }, "experiment");
      await git("revert", "--no-edit", "HEAD");
      expect(await readiness()).toMatchObject(needsReview);
    });

    it.each([
      ["another policy", () => reviewBranch([], "0".repeat(64))],
      ["unverified input", () => reviewBranch([], undefined, false)],
    ])("does not replay a review with %s", async (_, review) => {
      await startFeature();
      await review();
      await git("commit", "--amend", "-m", "reworded");
      expect(await readiness()).toMatchObject(needsReview);
    });

    describe.skipIf(process.platform === "win32")("when Git is too old to merge in a batch", () => {
      async function readinessWithOldGit() {
        const bin = join(root, ".diffowl", "bin");
        await mkdir(bin);
        const real = (await execa("which", ["git"])).stdout;
        await writeFile(
          join(bin, "git"),
          `#!/bin/sh\ncase "$*" in merge-tree*--stdin*) exit 129 ;; esac\nexec '${real}' "$@"\n`,
          { mode: 0o755 },
        );
        vi.stubEnv("PATH", `${bin}:${process.env["PATH"]}`);
        try {
          return await readiness();
        } finally {
          vi.unstubAllEnvs();
        }
      }

      it("needs one after a rebase", async () => {
        await startFeature();
        await reviewBranch();
        await moveMain({ "other.ts": "other\n" });
        await rebase();
        const result = await readinessWithOldGit();
        expect(result).toMatchObject({ ...needsReview, reason: "incompatible-lineage" });
        expect(result.diagnostic).toContain("Git 2.40");
      });

      it("still covers a reworded commit", async () => {
        await startFeature();
        await reviewBranch();
        await git("commit", "--amend", "-m", "reworded");
        expect(await readinessWithOldGit()).toMatchObject({ result: "ready" });
      });

      it("needs one when it cannot tell whether a later review was about this branch", async () => {
        await startFeature();
        await reviewBranch();
        const reviewed = head;
        await moveMain({ "other.ts": "other\n" });
        await rebase();
        await reviewCommit(head, { untracked: 1 });
        await git("reset", "--hard", reviewed);
        await git("commit", "--amend", "-m", "reworded");
        const result = await readinessWithOldGit();
        expect(result).toMatchObject({
          result: "not-ready",
          coverage: { checkpoint_review_id: null },
        });
      });
    });

    it("falls back to a new review when Git no longer has the reviewed commit", async () => {
      await startFeature();
      await reviewBranch();
      await git("commit", "--amend", "-m", "reworded");
      await git("reflog", "expire", "--expire=now", "--all");
      await git("gc", "--prune=now", "--quiet");
      expect(await readiness()).toMatchObject(needsReview);
    });
  });

  describe("problems on the commits that a replayed review read", () => {
    const defect = (evidence?: string): ReviewFinding => ({
      file: "list.ts",
      line: 30,
      severity: "warning",
      confidence: "high",
      title: "Known defect",
      body: "This is still wrong.",
      ...(evidence !== undefined && { evidence }),
    });
    /** Rebases over a base edit of line 30, so the quoted code is gone without anyone fixing it. */
    async function loseQuoteInRebase() {
      await moveMain({ "list.ts": lines(40, { 30: "thirty" }) });
      await rebase();
    }

    it("keeps an unanswered finding whose quote the new base edited, until it is fixed", async () => {
      await startFeature();
      await reviewBranch([defect("line 30")]);
      const reviewed = head;
      await loseQuoteInRebase();
      const blocked = await readiness();
      expect(blocked).toMatchObject({ reason: "finding-blocked", blockers: { open: 1 } });
      expect(blocked.diagnostic).toContain(reviewed.slice(0, 12));

      const state = await openStateDatabase(join(root, ".diffowl"));
      fixFinding(state.db, blocked.blocking_findings[0]!.id, {
        actor: "agent",
        note: "The base fixed it.",
        verifiedBy: ["test"],
        commitRef: head,
      });
      closeStateDatabase(state);
      expect(await readiness()).toMatchObject({ result: "ready" });
    });

    it("keeps a commit review's finding on a commit the branch review also read", async () => {
      await startFeature();
      await reviewCommit(head, { findings: [defect("line 30")] });
      await commit({ "second.ts": "second\n" }, "second");
      await reviewBranch();
      await loseQuoteInRebase();
      expect(await readiness()).toMatchObject({ reason: "finding-blocked", blockers: { open: 1 } });
    });

    it("keeps a concern that quoted no code", async () => {
      await startFeature();
      await reviewBranch([defect()]);
      await loseQuoteInRebase();
      expect(await readiness()).toMatchObject({
        reason: "finding-blocked",
        blockers: { untracked: 1 },
      });
    });

    /** Starts another attempt at the review's input. Returns a function that makes it fail. */
    async function retry(reviewId: string) {
      const state = await openStateDatabase(join(root, ".diffowl"));
      const operation = getReviewOperationById(
        state.db,
        getReviewById(state.db, reviewId)!.operationId,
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
      return () => {
        journal.finish(createFailedReviewExecutionProvenance(assignment, "failed"));
        journal.close();
      };
    }

    it("does not hide a newer attempt on a replaced commit, until a later review succeeds", async () => {
      await startFeature();
      const fail = await retry(await reviewBranch());
      await moveMain({ "other.ts": "other\n" });
      expect(await readiness()).toMatchObject({ reason: "review-pending" });
      await rebase();
      expect(await readiness()).toMatchObject({ reason: "review-pending" });
      fail();
      expect(await readiness()).toMatchObject({ reason: "review-failed" });
      await reviewBranch();
      expect(await readiness()).toMatchObject({ result: "ready" });
    });

    it("does not hide a failed attempt after the rebase when the base moves again", async () => {
      await startFeature();
      await reviewBranch();
      await moveMain({ "other.ts": "other\n" });
      await rebase();
      const attempted = await reviewBranch([], undefined, false);
      await (
        await retry(attempted)
      )();
      await moveMain({ "later.ts": "later\n" });
      expect(await readiness()).toMatchObject({ reason: "review-failed" });
    });

    it.each(["running", "failed"])(
      "does not hide a %s review when the commit it read is reworded",
      async (outcome) => {
        await startFeature();
        await reviewBranch();
        await moveMain({ "other.ts": "other\n" });
        await rebase();
        // Only the second attempt at the rebased commit exists, so no replayed review read it.
        const fail = await retry(await reviewBranch([], "0".repeat(64)));
        if (outcome === "failed") await fail();
        await git("commit", "--amend", "-m", "reworded");
        expect(await readiness()).toMatchObject({
          reason: outcome === "failed" ? "review-failed" : "review-pending",
        });
        if (outcome === "running") await fail();
      },
    );

    it("does not hide a failed review of an earlier merge of the base", async () => {
      await startFeature();
      await reviewBranch();
      await moveMain({ "other.ts": "other\n" });
      await git("merge", "--no-edit", "main");
      await recordHead();
      await (
        await retry(await reviewBranch([], "0".repeat(64)))
      )();
      await moveMain({ "later.ts": "later\n" });
      await git("merge", "--no-edit", "main");
      await recordHead();
      expect(await readiness()).toMatchObject({ reason: "review-failed" });
    });

    it("does not forget a finding from before an earlier reword after the base edits its quote", async () => {
      await startFeature();
      await reviewCommit(head, { findings: [defect("line 30")] });
      await git("commit", "--amend", "-m", "reworded");
      await recordHead();
      await reviewBranch();
      expect(await readiness()).toMatchObject({ reason: "finding-blocked" });
      await loseQuoteInRebase();
      await expectWithheld("still applies");
    });

    it("does not hide a failed commit review between two rewords", async () => {
      await startFeature();
      await reviewBranch();
      await git("commit", "--amend", "-m", "reworded");
      await recordHead();
      await (
        await retry(await reviewCommit(head))
      )();
      expect(await readiness()).toMatchObject({ reason: "review-failed" });
      await git("commit", "--amend", "-m", "reworded again");
      expect(await readiness()).toMatchObject({ reason: "review-failed" });
    });

    it("keeps a finding reported between two rebases that edit its quote", async () => {
      await startFeature();
      await reviewBranch();
      await moveMain({ "list.ts": lines(40, { 30: "thirty" }) });
      await rebase();
      await reviewCommit(head, { findings: [defect("thirty")] });
      expect(await readiness()).toMatchObject({ reason: "finding-blocked" });
      await moveMain({ "list.ts": lines(40, { 30: "THIRTY!" }) });
      await rebase();
      expect(await readiness()).toMatchObject({ reason: "finding-blocked", blockers: { open: 1 } });
    });

    it("does not forget a finding from before a reword after merging a base that edits its quote", async () => {
      await startFeature();
      await reviewCommit(head, { findings: [defect("line 30")] });
      await commit({ "second.ts": "second\n" }, "reworded", "--amend");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ reason: "finding-blocked" });
      await moveMain({ "list.ts": lines(40, { 30: "thirty" }) });
      await git("merge", "--no-edit", "main");
      await expectWithheld("still applies");
    });

    it("does not hide a failed review of part of a branch that was squashed", async () => {
      await startFeature();
      const part = await reviewBranch([], "0".repeat(64));
      await commit({ "second.ts": "second\n" }, "second");
      await reviewBranch();
      await (
        await retry(part)
      )();
      await git("reset", "--soft", base);
      await git("commit", "-m", "squashed");
      await expectWithheld("did not finish");
    });

    describe("fixes", () => {
      async function markFixed(commitRef: string | null) {
        const state = await openStateDatabase(join(root, ".diffowl"));
        const { id } = z
          .object({ id: z.string() })
          .parse(state.db.prepare("SELECT id FROM findings").get());
        fixFinding(state.db, id, {
          actor: "agent",
          note: "Fixed.",
          verifiedBy: ["test"],
          commitRef,
        });
        closeStateDatabase(state);
      }
      /** A review reports a defect in the first commit, and a reviewed second commit fixes it. */
      async function fixDefect() {
        await startFeature();
        const reviewId = await reviewBranch([defect("five")]);
        await commit({ "list.ts": lines(40, { 5: "FIVE" }) }, "fix");
        await markFixed(head);
        await reviewCommit(head);
        expect(await readiness()).toMatchObject({ result: "ready" });
        return reviewId;
      }

      it("does not count the review again when a revert undoes the fix", async () => {
        await fixDefect();
        await git("revert", "--no-edit", "HEAD");
        expect(await readiness()).toMatchObject({ reason: "stale-coverage" });
      });

      it("does not count the review again when a rebase drops the fix", async () => {
        await fixDefect();
        await moveMain({ "other.ts": "other\n" });
        await git("rebase", "--onto", "main", "HEAD~2", "HEAD~1");
        await git("checkout", "-B", "feature");
        await commit({ "second.ts": "second\n" }, "unrelated");
        await reviewCommit(head);
        expect(await readiness()).toMatchObject(needsReview);
      });

      it("still counts the review when the rebase kept the fix", async () => {
        const reviewId = await fixDefect();
        await moveMain({ "other.ts": "other\n" });
        await rebase();
        expect(await readiness()).toMatchObject({
          reason: "stale-coverage",
          coverage: { checkpoint_review_id: reviewId, uncovered_commits: [head] },
        });
        await reviewCommit(head);
        expect(await readiness()).toMatchObject({ result: "ready" });
      });

      it.each(["rebase", "merge", "reword"])(
        "does not count a review from before a %s when a later review's fix is reverted",
        async (step) => {
          await startFeature();
          const reported = [defect("five")];
          if (step === "reword") {
            await reviewCommit(head, { findings: reported });
            await git("commit", "--amend", "-m", "reworded");
            await recordHead();
            await reviewBranch();
          } else {
            await reviewBranch();
            await moveMain({ "other.ts": "other\n" });
            await git(step, "main", ...(step === "merge" ? ["--no-edit"] : []));
            await recordHead();
            await reviewBranch(reported);
          }
          await commit({ "list.ts": lines(40, { 5: "FIVE" }) }, "fix");
          await markFixed(head);
          await reviewCommit(head);
          expect(await readiness()).toMatchObject({ result: "ready" });
          await git("revert", "--no-edit", "HEAD");
          const id = await git("rev-parse", "HEAD");
          const result = await readiness();
          expect(result).toMatchObject({
            result: "not-ready",
            coverage: { uncovered_commits: [id] },
          });
          expect(result.diagnostic).toContain("recorded fix for fnd_");
        },
      );

      it("counts a review from after the fix, whatever happened to the fix commit", async () => {
        await startFeature();
        await reviewBranch([defect("five")]);
        await commit({ "list.ts": lines(40, { 5: "FIVE" }) }, "fix");
        await markFixed(head);
        await commit({ "list.ts": lines(40, { 5: "Five" }) }, "better fix", "--amend");
        const reviewId = await reviewBranch();
        await git("commit", "--amend", "-m", "reworded");
        await expectReplayed(reviewId);
        await moveMain({ "other.ts": "other\n" });
        await rebase();
        await expectReplayed(reviewId);
      });

      it.each(["revert", "rebase"])(
        "does not count the review again when a %s undoes a fix in a file that reviews skip",
        async (step) => {
          await startFeature();
          const [reviewed, start] = [head, base];
          await reviewBranch([defect("five")]);
          await commit({ "yarn.lock": "fixed\n" }, "fix");
          await markFixed(head);
          expect(await readiness()).toMatchObject({ result: "ready" });
          if (step === "revert") {
            await git("revert", "--no-edit", "HEAD");
          } else {
            await moveMain({ "other.ts": "other\n" });
            await git("rebase", "--onto", "main", start, reviewed);
            await git("checkout", "-B", "feature");
          }
          const result = await readiness();
          expect(result).toMatchObject({ result: "not-ready" });
          expect(result.diagnostic).toContain("recorded fix for fnd_");
        },
      );

      it.each(["base", "branch"])(
        "does not count the review again when the base takes back a fix recorded on the %s",
        async (recorded) => {
          await startFeature();
          await reviewBranch([defect("line 30")]);
          await moveMain({ "list.ts": lines(40, { 30: "thirty" }) });
          await rebase();
          await markFixed(recorded === "base" ? base : head);
          expect(await readiness()).toMatchObject({ result: "ready" });
          await moveMain({ "list.ts": lines(40) });
          await rebase();
          await expectWithheld("recorded fix for fnd_");
        },
      );

      it.each<[string, Rewrite]>([
        ["before a reword", async () => undefined],
        ["after a reword", () => git("commit", "--amend", "-m", "reworded")],
        [
          "after rewording every commit",
          () => git("rebase", "--exec", "git commit --amend --no-gpg-sign -m reworded", base),
        ],
      ])("counts a review that read the fix, when the fix is recorded %s", async (_, rewrite) => {
        await startFeature();
        await reviewBranch([defect("five")]);
        await commit({ "list.ts": lines(40, { 5: "FIVE" }) }, "fix");
        await commit({ "second.ts": "second\n" }, "second");
        const reviewId = await reviewBranch();
        await rewrite();
        await markFixed(await git("rev-parse", "HEAD~1"));
        await git("commit", "--amend", "-m", "reworded again");
        await expectReplayed(reviewId);
      });

      it("counts the review when the base has the fix", async () => {
        await startFeature();
        const reviewId = await reviewBranch([defect("line 30")]);
        await moveMain({ "list.ts": lines(40, { 30: "thirty" }) });
        await markFixed(base);
        await rebase();
        await expectReplayed(reviewId);
      });

      it.each<[string, () => Promise<string>]>([
        ["Git has deleted", () => git("rev-parse", "HEAD")],
        ["is not a commit ID", async () => "main"],
      ])("needs a new review when the recorded fix commit %s", async (_, readFix) => {
        await startFeature();
        await reviewBranch([defect("five")]);
        await git("branch", "reviewed");
        await commit({ "list.ts": lines(40, { 5: "FIVE" }) }, "fix");
        await markFixed(await readFix());
        await git("reset", "--hard", "HEAD~1");
        await git("commit", "--amend", "-m", "reworded");
        await git("reflog", "expire", "--expire=now", "--all");
        await git("gc", "--prune=now", "--quiet");
        await recordHead();
        const result = await readiness();
        expect(result).toMatchObject(needsReview);
        expect(result.diagnostic).toContain("recorded fix for fnd_");

        await expectReplayed(await reviewBranch());
      });

      it("does not count the review again when a rebase drops the fix and the commit that was reported", async () => {
        await startFeature();
        await reviewBranch();
        const [reviewed, start] = [head, base];
        await commit({ "second.ts": "second\n" }, "second");
        await reviewBranch([defect("five")]);
        await commit({ "list.ts": lines(40, { 5: "FIVE" }) }, "fix");
        await markFixed(head);
        await reviewCommit(head);
        expect(await readiness()).toMatchObject({ result: "ready" });
        await moveMain({ "other.ts": "other\n" });
        await git("rebase", "--onto", "main", start, reviewed);
        await git("checkout", "-B", "feature");
        await recordHead();
        expect(await readiness()).toMatchObject(needsReview);
      });

      it("counts a review that read a fix that undid the whole change", async () => {
        await startFeature();
        await reviewBranch([defect("five")]);
        await commit({ "list.ts": lines(40), "feature.ts": null }, "fix");
        await commit({ "second.ts": "second\n" }, "second");
        const reviewId = await reviewBranch();
        await markFixed(await git("rev-parse", "HEAD~1"));
        await git("commit", "--amend", "-m", "reworded");
        await expectReplayed(reviewId);
      });

      it("counts the review when the fix undid the whole change", async () => {
        await startFeature();
        const reviewId = await reviewBranch([defect("five")]);
        await git("commit", "--amend", "-m", "reworded");
        await commit({ "list.ts": lines(40), "feature.ts": null }, "fix");
        await markFixed(head);
        await reviewCommit(head);
        await commit({ "second.ts": "second\n" }, "second");
        await reviewCommit(head);
        await expectReplayed(reviewId);
      });

      it.each<[string, string | undefined, Rewrite]>([
        ["renamed the flagged file", "feature", () => git("mv", "feature.ts", "feat.ts")],
        ["only reworded, for a removed line", "line 5", async () => undefined],
        ["only reworded, for an unchanged line", "line 6", async () => undefined],
      ])(
        "notices an undone fix of a finding from before an amend that %s",
        async (_, evidence, amend) => {
          await startFeature();
          const file = evidence === "feature" ? "feature.ts" : "list.ts";
          await reviewCommit(head, { findings: [{ ...defect(evidence), file }] });
          await amend();
          await git("commit", "--amend", "-m", "amended");
          await recordHead();
          await reviewBranch();
          await commit({ "list.ts": lines(40, { 5: "FIVE", 6: "SIX" }) }, "fix");
          await markFixed(head);
          await reviewCommit(head);
          expect(await readiness()).toMatchObject({ result: "ready" });
          await git("revert", "--no-edit", "HEAD");
          const result = await readiness();
          expect(result).toMatchObject({ reason: "stale-coverage" });
          expect(result.diagnostic).toContain("recorded fix for fnd_");
        },
      );

      it("does not count the review again when it was running while the undone fix was recorded", async () => {
        await startFeature();
        await reviewCommit(head, { findings: [defect("five")] });
        await commit({ "list.ts": lines(40, { 5: "FIVE" }) }, "fix");
        const fix = head;
        await git("reset", "--hard", "HEAD~1");
        await pipelineReview([], undefined, undefined, () => markFixed(fix));
        await git("reset", "--hard", fix);
        await reviewCommit(fix);
        expect(await readiness()).toMatchObject({ result: "ready" });
        await git("revert", "--no-edit", "HEAD");
        const result = await readiness();
        expect(result).toMatchObject({ reason: "stale-coverage" });
        expect(result.diagnostic).toContain("recorded fix for fnd_");
      });

      it("needs a new review when the state does not say which commit has the fix", async () => {
        await startFeature();
        await reviewBranch([defect("five")]);
        await markFixed(null);
        await git("commit", "--amend", "-m", "reworded");
        expect(await readiness()).toMatchObject(needsReview);
      });
    });

    it("waits for a hook review of a replaced commit", async () => {
      await startFeature();
      await reviewBranch();
      const queue = join(root, ".diffowl", "pending-reviews");
      await mkdir(queue, { recursive: true });
      await writeFile(
        join(queue, head),
        JSON.stringify({ sha: head, queuedAt: new Date().toISOString() }),
      );
      await git("commit", "--amend", "-m", "reworded");
      expect(await readiness()).toMatchObject({ reason: "review-pending" });
    });

    it("waits for a hook review of a commit between two rewords", async () => {
      await startFeature();
      await reviewBranch();
      await git("commit", "--amend", "-m", "reworded");
      await recordHead();
      const queue = join(root, ".diffowl", "pending-reviews");
      await mkdir(queue, { recursive: true });
      await writeFile(
        join(queue, head),
        JSON.stringify({ sha: head, queuedAt: new Date().toISOString() }),
      );
      await git("commit", "--amend", "-m", "reworded again");
      expect(await readiness()).toMatchObject({ reason: "review-pending" });
    });

    it("keeps a finding about a file that the branch leaves alone between two rewords", async () => {
      await startFeature();
      await reviewBranch();
      await git("commit", "--amend", "-m", "reworded");
      await recordHead();
      await reviewCommit(head, { findings: [{ ...defect("price"), file: "price.ts" }] });
      expect(await readiness()).toMatchObject({ reason: "finding-blocked" });
      await git("commit", "--amend", "-m", "reworded again");
      expect(await readiness()).toMatchObject({ reason: "finding-blocked", blockers: { open: 1 } });
    });

    describe("on one of several commits", () => {
      /** Replaces both commits of the branch, and keeps what each of them changes. */
      async function rewordBoth(message: string) {
        const [tip, first] = [await git("rev-parse", "HEAD"), await git("rev-parse", "HEAD~1")];
        await git("reset", "--hard", first);
        await git("commit", "--amend", "-m", `${message} 1`);
        await git("cherry-pick", tip);
        await git("commit", "--amend", "-m", `${message} 2`);
        await recordHead();
      }
      async function startTwoCommits() {
        await startFeature();
        await commit({ "list.ts": lines(40, { 5: "FIVE" }) }, "second");
        await reviewBranch();
        await rewordBoth("reworded");
      }

      it("keeps a concern that quoted no code between two rewords", async () => {
        await startTwoCommits();
        await reviewCommit(await git("rev-parse", "HEAD~1"), { untracked: 1 });
        const blocked = { reason: "finding-blocked", blockers: { untracked: 1 } };
        expect(await readiness()).toMatchObject(blocked);
        await rewordBoth("reworded again");
        expect(await readiness()).toMatchObject(blocked);
      });

      it.each(["a finding", "a concern that quoted no code", "a failed review"])(
        "does not forget %s on one commit after a rebase and a squash",
        async (problem) => {
          await startTwoCommits();
          await moveMain({ "other.ts": "other\n" });
          await rebase();
          const id = await reviewCommit(await git("rev-parse", "HEAD~1"), {
            findings: problem === "a finding" ? [{ ...defect("price"), file: "price.ts" }] : [],
            untracked: problem === "a concern that quoted no code" ? 1 : 0,
          });
          if (problem === "a failed review") (await retry(id))();
          const { reason } = await readiness();
          expect(reason).toBe(problem === "a failed review" ? "review-failed" : "finding-blocked");
          await git("reset", "--soft", "main");
          await git("commit", "-m", "squashed");
          await expectWithheld("an earlier version of the branch");
        },
      );

      it("does not hide a failed review when the branch merges the base", async () => {
        await startTwoCommits();
        const first = await git("rev-parse", "HEAD~1");
        await (
          await retry(await reviewCommit(first))
        )();
        await rewordBoth("reworded again");
        expect(await readiness()).toMatchObject({ reason: "review-failed" });
        await moveMain({ "other.ts": "other\n" });
        await git("merge", "--no-edit", "main");
        await recordHead();
        expect(await readiness()).toMatchObject({ reason: "review-failed" });

        await reviewCommit(first);
        expect(await readiness()).toMatchObject({ result: "ready" });
      });
    });

    it("ignores a failed review of one commit once a later review succeeds", async () => {
      await startFeature();
      const part = head;
      await (
        await retry(await reviewCommit(part))
      )();
      await commit({ "second.ts": "second\n" }, "second");
      const reviewId = await reviewBranch();
      await git("reset", "--soft", base);
      await git("commit", "-m", "squashed");
      await expectReplayed(reviewId);

      await (
        await retry(await reviewCommit(part))
      )();
      expect(await readiness()).toMatchObject(needsReview);
      await reviewCommit(part);
      await expectReplayed(reviewId);
    });

    it("asks for a review when a commit that was split and squashed has a failed one", async () => {
      await startFeature();
      await reviewBranch();
      await git("reset", "--soft", base);
      await git("restore", "--staged", "feature.ts");
      await git("commit", "-m", "part 1");
      const part = await git("rev-parse", "HEAD");
      await git("add", "--all");
      await git("commit", "-m", "part 2");
      await (
        await retry(await reviewCommit(part))
      )();
      expect(await readiness()).toMatchObject({ reason: "review-failed" });
      await git("reset", "--soft", base);
      await git("commit", "-m", "squashed");
      await expectWithheld("did not finish");
    });

    it.each(["a finding", "a concern that quoted no code", "a failed review"])(
      "does not blame a stacked branch for %s about its landed parent",
      async (problem) => {
        await startFeature();
        const parent = head;
        const id = await reviewCommit(head, {
          findings: problem === "a finding" ? [defect("five")] : [],
          untracked: problem === "a concern that quoted no code" ? 1 : 0,
        });
        await commit({ "child.ts": "child\n" }, "child");
        await reviewBranch();
        if (problem === "a failed review") (await retry(id))();
        await git("checkout", "main");
        await git("merge", "--squash", parent);
        await git("commit", "-m", "land the parent");
        await recordBase();
        await git("checkout", "feature");
        await git("rebase", "--onto", "main", parent);
        expect(await git("diff", "--name-only", "main")).toBe("child.ts");
        await expectWithheld("earlier version of the branch");
        await git("commit", "--amend", "-m", "reworded");
        expect(await readiness()).toMatchObject({ result: "ready" });
      },
    );

    it("clears a fixed concern that quoted no code with a new review of the squash", async () => {
      await startFeature();
      await reviewCommit(head, { untracked: 1 });
      await commit({ "list.ts": lines(40, { 5: "FIVE" }) }, "fix");
      await reviewBranch();
      await git("reset", "--soft", base);
      await git("commit", "-m", "squashed");
      await expectWithheld("a concern without an ID");
    });

    it("does not wait for the failed hook review of a replaced commit after a new review", async () => {
      await startFeature();
      await reviewBranch();
      const queue = join(root, ".diffowl", "pending-reviews");
      await mkdir(queue, { recursive: true });
      // Later than the review, even in the same millisecond.
      const queuedAt = new Date(Date.now() + 1).toISOString();
      await writeFile(join(queue, head), JSON.stringify({ sha: head, queuedAt }));
      await writeFile(
        join(queue, `${head}.result.json`),
        JSON.stringify({ sha: head, exitCode: 1, signal: null, timestamp: queuedAt }),
      );
      await git("commit", "--amend", "-m", "reworded");
      await recordHead();
      expect(await readiness()).toMatchObject({ reason: "review-failed" });
      await expectReplayed(await reviewBranch());
    });

    it("does not wait for the hook marker of a replaced commit that a later review read", async () => {
      await startFeature();
      const queue = join(root, ".diffowl", "pending-reviews");
      await mkdir(queue, { recursive: true });
      const queuedAt = new Date(0).toISOString();
      await writeFile(join(queue, head), JSON.stringify({ sha: head, queuedAt }));
      await writeFile(
        join(queue, `${head}.result.json`),
        JSON.stringify({ sha: head, exitCode: 1, signal: null, timestamp: queuedAt }),
      );
      const reviewId = await reviewBranch();
      expect(await readiness()).toMatchObject({ reason: "review-pending" });
      await git("commit", "--amend", "-m", "reworded");
      await expectReplayed(reviewId);
    });

    it.skipIf(process.platform === "win32")(
      "runs no more Git processes when there are more reviews and fixed findings",
      async () => {
        await startFeature();
        await reviewBranch();
        const fixAll = async () => {
          const state = await openStateDatabase(join(root, ".diffowl"));
          const open = z
            .array(z.object({ id: z.string() }))
            .parse(state.db.prepare("SELECT id FROM findings WHERE status = 'open'").all());
          for (const { id } of open)
            fixFinding(state.db, id, {
              actor: "agent",
              note: "Fixed.",
              verifiedBy: ["test"],
              commitRef: head,
            });
          closeStateDatabase(state);
        };
        const addBranch = async (name: string) => {
          await git("checkout", "-B", name, "main");
          const evidence = `${name} code`;
          await commit(
            { "list.ts": lines(40, { 20: evidence }), [`${name}.ts`]: `${name} file\n` },
            name,
          );
          await reviewCommit(head, {
            findings: [
              { ...defect(evidence), title: name },
              { ...defect(`${name} file`), title: `${name} file`, file: `${name}.ts` },
            ],
          });
          await fixAll();
          await git("checkout", "feature");
        };
        const bin = join(root, ".diffowl", "bin");
        const log = join(root, ".diffowl", "git-calls");
        await mkdir(bin);
        const real = (await execa("which", ["git"])).stdout;
        await writeFile(
          join(bin, "git"),
          `#!/bin/sh\necho call >> '${log}'\nexec '${real}' "$@"\n`,
          { mode: 0o755 },
        );
        const countCalls = async () => {
          await writeFile(log, "");
          vi.stubEnv("PATH", `${bin}:${process.env["PATH"]}`);
          try {
            expect(await readiness()).toMatchObject({ result: "ready" });
          } finally {
            vi.unstubAllEnvs();
          }
          return (await readFile(log, "utf8")).split("\n").length;
        };
        await git("commit", "--amend", "-m", "reworded");
        await addBranch("one");
        const few = await countCalls();
        for (const name of ["two", "three", "four", "five", "six"]) await addBranch(name);
        expect(await countCalls()).toBe(few);
        await recordHead();
        await reviewBranch();
        await git("commit", "--amend", "-m", "reworded again");
        expect(await countCalls()).toBeLessThanOrEqual(few);
      },
    );

    it("waits for a review of a squashed commit that began before the branch review", async () => {
      await startFeature();
      const part = head;
      const fail = await retry(await reviewCommit(part));
      await commit({ "second.ts": "second\n" }, "second");
      await reviewBranch();
      expect(await readiness()).toMatchObject({ reason: "review-pending" });
      await git("reset", "--soft", base);
      await git("commit", "-m", "squashed");
      expect(await readiness()).toMatchObject(needsReview);
      await fail();
    });

    it("does not hide a review without a coverage record when its commit is reworded", async () => {
      await startFeature();
      await reviewBranch();
      await git("commit", "--amend", "-m", "reworded");
      await recordHead();
      await reviewCommit(head, { legacy: "unpublished" });
      expect(await readiness()).toMatchObject({ reason: "review-failed" });
      await git("commit", "--amend", "-m", "reworded again");
      expect(await readiness()).toMatchObject({ reason: "review-failed" });
    });

    it("accepts a review of the reworded commit as the retry of a failed one", async () => {
      await startFeature();
      await reviewBranch();
      await commit({ "second.ts": "second\n" }, "second");
      const replaced = head;
      await reviewBranch();
      await (
        await retry(await reviewCommit(head))
      )();
      await git("commit", "--amend", "-m", "reworded");
      await recordHead();
      const failed = await readiness();
      expect(failed).toMatchObject({
        reason: "review-failed",
        failure: { kind: "failed-execution", target: { kind: "commit", head_commit: replaced } },
      });
      expect(failed.diagnostic).toContain("This branch has replaced that commit.");
      await reviewCommit(head);
      expect(await readiness()).toMatchObject({ result: "ready" });
    });

    describe("when a review read this exact branch", () => {
      /** Copies the first commit of the branch, or all of it, to another branch. */
      async function copyToOther(commits: string) {
        await git("checkout", "-B", "other", "main");
        await git("cherry-pick", commits);
        await git("commit", "--amend", "-m", "copied");
        await recordHead();
      }
      async function returnToFeature() {
        await git("checkout", "feature");
        await recordHead();
      }

      it.each(["first commit", "whole change"])(
        "ignores attempts at another branch with its %s",
        async (part) => {
          await startFeature();
          if (part === "first commit") await commit({ "second.ts": "second\n" }, "second");
          const reviewId = await reviewBranch();
          await copyToOther(part === "first commit" ? "feature~1" : "feature");
          const fail = await retry(await reviewBranch([], "0".repeat(64)));
          await returnToFeature();
          await expectReplayed(reviewId);
          await fail();
          await expectReplayed(reviewId);
        },
      );

      it("ignores a failed attempt at a copy of it when later commits have their own reviews", async () => {
        await startFeature();
        const reviewId = await reviewBranch();
        await commit({ "second.ts": "second\n" }, "second");
        await reviewCommit(head);
        await copyToOther("feature~1");
        await (
          await retry(await reviewBranch([], "0".repeat(64)))
        )();
        await returnToFeature();
        await expectReplayed(reviewId);
      });

      it.each(["a finding", "a concern that quoted no code"])(
        "ignores %s about code that only the other branch still has",
        async (problem) => {
          await startFeature();
          await commit({ "list.ts": lines(40, { 5: "replaced" }) }, "replace the line");
          const reviewId = await reviewBranch();
          await copyToOther("feature~1");
          await reviewBranch([problem === "a finding" ? defect("five") : defect()]);
          await returnToFeature();
          await expectReplayed(reviewId);
        },
      );

      it("still counts it when a newer review of the same change does not count", async () => {
        await startFeature();
        const reviewId = await reviewBranch();
        await commit({ "list.ts": lines(40, { 5: "five", 9: "defect" }) }, "add a defect");
        await reviewCommit(head, { findings: [defect("defect")] });
        await commit({ "list.ts": lines(40, { 5: "five", 9: "nine" }) }, "replace it");
        await reviewBranch();
        await git("reset", "--soft", "HEAD~2");
        await git("commit", "-m", "squashed repair");
        await recordHead();
        const repair = await reviewCommit(head);
        expect(await readiness()).toMatchObject({
          result: "ready",
          coverage: { checkpoint_review_id: reviewId, repair_review_ids: [repair] },
        });
      });
    });

    it("is not confused by a later review of an unrelated history", async () => {
      await startFeature();
      const reviewId = await reviewBranch();
      await git("checkout", "--orphan", "unrelated");
      await commit({ "list.ts": "unrelated\n" }, "unrelated");
      await reviewCommit(head, { findings: [defect("unrelated")] });
      await git("checkout", "feature");
      await git("commit", "--amend", "-m", "reworded");
      await expectReplayed(reviewId);
    });

    it("sets aside an unverified review of a commit that the branch review covers", async () => {
      await startFeature();
      const reviewId = await reviewBranch();
      await reviewCommit(head, { inputVerified: false });
      await git("commit", "--amend", "-m", "reworded");
      await expectReplayed(reviewId);
    });
  });
});
