import { chmod, cp, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { describe, expect, it, vi } from "vitest";
import { renderReadiness } from "../output/readiness.js";
import { getReadiness } from "./readiness.js";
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
import {
  lines,
  readiness,
  commit,
  startFeature,
  moveMain,
  rebase,
  expectReplayed,
  needsReview,
  type Rewrite,
} from "./readiness.replay.test-support.js";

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
});
