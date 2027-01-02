import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { dismissFinding, fixFinding } from "../state/lifecycle.js";
import { closeStateDatabase, openStateDatabase } from "../state/db.js";
import {
  base,
  git,
  head,
  recordBase,
  recordHead,
  reviewBranch,
  reviewCommit,
  root,
  useReadinessRepository,
} from "./readiness.test-support.js";
import { getBranchReadiness } from "./readiness.js";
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
  loseQuoteInRebase,
  retry,
} from "./readiness.replay.test-support.js";

describe("review readiness", () => {
  useReadinessRepository();

  describe("problems on the commits that a replayed review read", () => {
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

    it("asks for a review when a branch review of part of a split and squashed commit failed", async () => {
      await startFeature();
      await reviewBranch();
      await git("reset", "--soft", base);
      await git("restore", "--staged", "feature.ts");
      await git("commit", "-m", "part 1");
      await recordHead();
      await (
        await retry(await reviewBranch([], "0".repeat(64)))
      )();
      await git("add", "--all");
      await git("commit", "-m", "part 2");
      expect(await readiness()).toMatchObject({ reason: "review-failed" });
      await git("reset", "--soft", base);
      await git("commit", "-m", "squashed");
      await expectWithheld("did not finish");
    });

    it("asks for a review when that failed review came after a rebase and another base move", async () => {
      await startFeature();
      await reviewBranch();
      await moveMain({ "other.ts": "other\n" });
      await rebase();
      const start = base;
      await git("reset", "--soft", start);
      await git("restore", "--staged", "feature.ts");
      await git("commit", "-m", "part 1");
      await git("stash", "--include-untracked");
      await moveMain({ "later.ts": "later\n" });
      await (
        await retry(await reviewBranch([], "0".repeat(64)))
      )();
      await git("stash", "pop");
      await git("add", "--all");
      await git("commit", "-m", "part 2");
      await git("reset", "--soft", start);
      await git("commit", "-m", "squashed");
      await expectWithheld("did not finish");
    });

    it("keeps a warning on the current commit when a replaced one is later rated informational", async () => {
      await startFeature();
      const replaced = head;
      await reviewBranch([defect("five")]);
      await git("commit", "--amend", "-m", "reworded");
      await recordHead();
      await reviewCommit(head, { findings: [defect("five")] });
      await reviewCommit(replaced, { findings: [{ ...defect("five"), severity: "info" }] });
      expect(await readiness()).toMatchObject({ reason: "finding-blocked", blockers: { open: 1 } });
    });

    it("ignores a warning that a later review of the same commit rated informational", async () => {
      await startFeature();
      await commit({ "list.ts": lines(40, { 5: "five", 30: "thirty" }) }, "second");
      await reviewCommit(head, { findings: [defect("thirty")] });
      await reviewCommit(head, { findings: [{ ...defect("thirty"), severity: "info" }] });
      await commit({ "list.ts": lines(40, { 5: "five" }) }, "third");
      const reviewId = await reviewBranch();
      await git("reset", "--soft", base);
      await git("commit", "-m", "squashed");
      await expectReplayed(reviewId);
    });

    it("publishes only the unresolved findings of a replaced commit", async () => {
      await startFeature();
      await reviewBranch([
        { ...defect("five"), title: "Dismissed defect" },
        { ...defect("feature"), file: "feature.ts" },
      ]);
      const state = await openStateDatabase(join(root, ".diffowl"));
      const { id } = z
        .object({ id: z.string() })
        .parse(
          state.db
            .prepare(
              "SELECT finding_id AS id FROM finding_observations WHERE title = 'Dismissed defect'",
            )
            .get(),
        );
      dismissFinding(state.db, id, { actor: "agent", reason: "Not a bug." });
      closeStateDatabase(state);
      await git("commit", "--amend", "-m", "reworded");
      const { branch } = await getBranchReadiness({ projectRoot: root, base: "main" });
      expect(branch?.findings.map(({ title }) => title)).toEqual(["Known defect"]);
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

      it.each(["branch", "commit", "hook"])(
        "ignores an unfinished %s review of a copy of its first commit when a later one was reworded",
        async (kind) => {
          await startFeature();
          await reviewBranch();
          await commit({ "second.ts": "second\n" }, "second");
          const reviewId = await reviewBranch();
          await git("commit", "--amend", "-m", "reworded");
          await copyToOther("feature~1");
          if (kind === "hook") {
            const queue = join(root, ".diffowl", "pending-reviews");
            await mkdir(queue, { recursive: true });
            await writeFile(
              join(queue, head),
              JSON.stringify({ sha: head, queuedAt: new Date().toISOString() }),
            );
          } else {
            const attempted =
              kind === "branch" ? await reviewBranch([], "0".repeat(64)) : await reviewCommit(head);
            await (
              await retry(attempted)
            )();
          }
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
