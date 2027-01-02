import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { fixFinding } from "../state/lifecycle.js";
import { closeStateDatabase, openStateDatabase } from "../state/db.js";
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
import {
  lines,
  readiness,
  commit,
  startFeature,
  moveMain,
  rebase,
  expectReplayed,
  needsReview,
  expectWithheld,
  defect,
  type Rewrite,
} from "./readiness.replay.test-support.js";

describe("review readiness", () => {
  useReadinessRepository();

  describe("problems on the commits that a replayed review read", () => {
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

      it.each(["reverted", "dropped by a rebase"])(
        "does not count a review of moved code again when its fix is %s",
        async (undone) => {
          await startFeature();
          await reviewCommit(head, { findings: [defect("five")] });
          // The flagged code moves to another file, and the file it came from stays.
          await commit({ "list.ts": lines(40), "moved.ts": "five\n" }, "moved", "--amend");
          await reviewBranch();
          await commit({ "moved.ts": "FIVE\n" }, "fix");
          await markFixed(head);
          await reviewCommit(head);
          expect(await readiness()).toMatchObject({ result: "ready" });
          if (undone === "reverted") await git("revert", "--no-edit", "HEAD");
          else {
            await moveMain({ "other.ts": "other\n" });
            await git("rebase", "--onto", "main", "HEAD~2", "HEAD~1");
            await git("checkout", "-B", "feature");
          }
          await recordHead();
          const result = await readiness();
          expect(result.result).toBe("not-ready");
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

      it("does not count the review again when the base takes back a fix that kept the quoted line", async () => {
        await startFeature();
        const reviewId = await reviewBranch([defect("line 30")]);
        await moveMain({ "list.ts": lines(40, { 29: "guard" }) });
        await markFixed(base);
        await rebase();
        await expectReplayed(reviewId);
        await moveMain({ "list.ts": lines(40, { 15: "fifteen", 29: "guard" }) });
        await rebase();
        await expectReplayed(reviewId);
        await moveMain({ "list.ts": lines(40, { 15: "fifteen" }) });
        await rebase();
        await expectWithheld("recorded fix for fnd_");
      });

      it("does not count the review again when the base takes back part of a fix", async () => {
        await startFeature();
        const reviewId = await reviewBranch([defect("line 30")]);
        await moveMain({ "list.ts": lines(40, { 30: "thirty" }), "guard.ts": "guard\n" });
        await markFixed(base);
        await rebase();
        await expectReplayed(reviewId);
        await moveMain({ "guard.ts": null });
        await rebase();
        await expectWithheld("recorded fix for fnd_");
      });

      it("does not count the review again when the branch takes back a skipped file of a base fix", async () => {
        await startFeature();
        const reviewId = await reviewBranch([defect("line 30")]);
        await moveMain({ "list.ts": lines(40, { 30: "thirty" }), "deps.lock": "fixed\n" });
        await markFixed(base);
        await rebase();
        await expectReplayed(reviewId);
        await commit({ "deps.lock": null }, "feature", "--amend");
        await expectWithheld("recorded fix for fnd_");
      });

      it.skipIf(process.platform === "win32")(
        "counts a fix of a file mode only while the base has it",
        async () => {
          const setMode = async (mode: number) => {
            await git("checkout", "main");
            await chmod(join(root, "list.ts"), mode);
            await commit({}, "change the mode");
            await recordBase();
            await git("checkout", "feature");
            await rebase();
          };
          await startFeature();
          const reviewId = await reviewBranch([defect("line 30")]);
          await setMode(0o755);
          await markFixed(base);
          await moveMain({ "other.ts": "other\n" });
          await rebase();
          await expectReplayed(reviewId);
          await setMode(0o644);
          await expectWithheld("recorded fix for fnd_");
        },
      );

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
  });
});
