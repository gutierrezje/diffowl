import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getReadiness } from "./readiness.js";
import {
  base,
  git,
  head,
  pipelineReview,
  recordBase,
  recordHead,
  reviewBranch,
  root,
  useReadinessRepository,
} from "./readiness.test-support.js";

describe("review readiness", () => {
  useReadinessRepository();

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
      await recordHead();

      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
    });

    it("ignores an old failed review of a clean merge of the base", async () => {
      await reviewBranch();
      await moveMain("other.ts", "export const other = 1;\n");
      await git("merge", "--no-ff", "main", "-m", "merge main");
      await recordHead();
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
      await recordHead();
      await recordBase();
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
      await recordHead();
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
      await recordHead();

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
      await recordHead();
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

    it("carries a checkpoint to a newer base the branch has not merged", async () => {
      const checkpoint = await reviewBranch();
      await moveMain("other.ts", "export const other = 1;\n");
      await git("merge", "--no-ff", "main", "-m", "merge main");
      await recordHead();
      await moveMain("later.ts", "export const later = 1;\n");

      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
        coverage: { checkpoint_review_id: checkpoint, uncovered_commits: [] },
      });
    });
  });
});
