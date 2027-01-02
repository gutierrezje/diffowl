import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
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
import { git, recordBase, recordHead, reviewBranch, root } from "./readiness.test-support.js";

export const lines = (count: number, edits: Record<number, string> = {}) =>
  Array.from({ length: count }, (_, index) => `${edits[index + 1] ?? `line ${index + 1}`}\n`).join(
    "",
  );

export type Rewrite = () => Promise<string | void>;

export const readiness = (ref = "main") => getReadiness({ projectRoot: root, base: ref });

export async function commit(
  files: Record<string, string | null>,
  message: string,
  ...options: string[]
) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) await rm(join(root, path));
    else await writeFile(join(root, path), content);
  }
  await git("add", "--all");
  await git("commit", "-m", message, ...options);
  await recordHead();
}

/** Puts a 40-line file on main and starts a feature branch that edits its line 5 and adds a file. */
export async function startFeature() {
  await git("checkout", "main");
  await commit({ "list.ts": lines(40) }, "add list");
  await recordBase();
  await git("checkout", "-B", "feature");
  await commit({ "list.ts": lines(40, { 5: "five" }), "feature.ts": "feature\n" }, "feature");
}

export async function moveMain(files: Record<string, string | null>) {
  await git("checkout", "main");
  await commit(files, "main moves");
  await recordBase();
  await git("checkout", "feature");
  await recordHead();
}

export async function rebase() {
  await git("rebase", "main");
  await recordHead();
}

export async function expectReplayed(reviewId: string) {
  expect(await readiness()).toMatchObject({
    result: "ready",
    coverage: { checkpoint_review_id: reviewId, uncovered_commits: [] },
  });
}

export const needsReview = { result: "not-ready", next_action: "review-branch" };

/** An earlier review does not count, and a new one is always enough. */
export async function expectWithheld(cause: string) {
  await recordHead();
  const result = await readiness();
  expect(result).toMatchObject({ ...needsReview, reason: "incompatible-lineage" });
  expect(result.diagnostic).toContain(cause);
  await expectReplayed(await reviewBranch());
}

export const defect = (evidence?: string): ReviewFinding => ({
  file: "list.ts",
  line: 30,
  severity: "warning",
  confidence: "high",
  title: "Known defect",
  body: "This is still wrong.",
  ...(evidence !== undefined && { evidence }),
});

/** Rebases over a base edit of line 30, so the quoted code is gone without anyone fixing it. */
export async function loseQuoteInRebase() {
  await moveMain({ "list.ts": lines(40, { 30: "thirty" }) });
  await rebase();
}

/** Starts another attempt at the review's input. Returns a function that makes it fail. */
export async function retry(reviewId: string) {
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
