import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderReadiness } from "../output/readiness.js";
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
import {
  base,
  git,
  head,
  pipelineReview,
  recordHead,
  reviewBranch,
  reviewCommit,
  root,
  useReadinessRepository,
} from "./readiness.test-support.js";

describe("review failure diagnostics", () => {
  useReadinessRepository();

  it("identifies a failed execution before publication and clears it after a compatible retry", async () => {
    const checkpoint = await reviewBranch();
    const commitReview = await reviewCommit(head);
    const { journal, assignment } = await startAttempt(commitReview);
    journal.record({ type: "phase", phase: "provider-work", attempt: 1 });
    const failedExecution = journal.finish(
      createFailedReviewExecutionProvenance(assignment, "failed"),
    );
    journal.close();
    const failed = await getReadiness({ projectRoot: root, base: "main" });
    expect(failed).toMatchObject({
      reason: "review-failed",
      next_action: "inspect-failure",
      failure: {
        source: "execution",
        kind: "failed-execution",
        execution_id: journal.executionId,
        target: { kind: "commit", head_commit: head },
        terminal_outcome: "failed",
        timestamp: failedExecution.updatedAt,
        last_phase: "provider-work",
        exit_code: null,
      },
    });
    expect(renderReadiness(failed)).toContain(
      `Review execution ${journal.executionId} for commit ${head} failed at ${failedExecution.updatedAt} during provider-work.`,
    );
    expect(renderReadiness(failed)).toContain(
      "Match the execution ID and last phase above to runner output.",
    );
    await pipelineReview([], { kind: "commit", ref: head });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      failure: null,
      coverage: { checkpoint_review_id: checkpoint, repair_review_ids: [] },
    });
  });

  it("identifies a completed execution that did not publish a review", async () => {
    const reviewId = await reviewBranch();
    const { journal, assignment } = await startAttempt(reviewId);
    journal.record({ type: "phase", phase: "persistence" });
    const execution = journal.finish({
      cohortId: assignment.cohortId,
      reviewerId: assignment.reviewerId,
      role: assignment.role,
      backend: assignment.selection.backend,
      requestedModel: assignment.selection.requestedModel,
      effectiveModel: "test/model",
      preferenceSource: assignment.selection.source,
      reasoningEffort: null,
      sessionId: "missing-publication",
      terminalOutcome: "completed",
    });
    journal.close();

    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      reason: "review-failed",
      failure: {
        source: "execution",
        kind: "missing-publication",
        execution_id: journal.executionId,
        target: { kind: "base", head_commit: head },
        terminal_outcome: "completed",
        timestamp: execution.updatedAt,
        last_phase: "completion",
        exit_code: null,
      },
    });
  });

  it("supersedes an old hook failure after a manual retry while preserving queued work", async () => {
    await reviewBranch();
    const queue = join(root, ".diffowl", "pending-reviews");
    await mkdir(queue);
    const marker = JSON.stringify({ sha: head, queuedAt: new Date().toISOString() });
    const timestamp = new Date().toISOString();
    const failure = JSON.stringify({
      exitCode: 1,
      timestamp,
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
    const rawTimestamp = "provider output token: never expose";
    await writeFile(
      join(queue, `${head}.result.json`),
      JSON.stringify({ exitCode: 1, timestamp: rawTimestamp, commit: head }),
    );
    const failed = await getReadiness({ projectRoot: root, base: "main" });
    expect(failed).toMatchObject({
      reason: "review-failed",
      next_action: "inspect-failure",
      failure: {
        source: "hook-queue",
        kind: "failed-hook",
        execution_id: null,
        target: { kind: "hook", head_commit: head },
        terminal_outcome: null,
        timestamp: null,
        last_phase: null,
        exit_code: 1,
      },
    });
    expect(failed.diagnostic).toContain("unknown time");
    expect(JSON.stringify(failed)).not.toContain(rawTimestamp);
    expect(await getReadiness({ projectRoot: root, base: "main" })).toEqual(failed);
    await writeFile(join(queue, head), "broken JSON");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "error",
      exit_code: 2,
    });
  });

  it("selects the newest relevant hook failure deterministically", async () => {
    const olderCommit = head;
    await writeFile(join(root, "price.ts"), "export const price = 13;\n");
    await git("commit", "-am", "another change");
    await recordHead();
    const newerCommit = head;
    await reviewBranch();
    const queue = join(root, ".diffowl", "pending-reviews");
    await mkdir(queue);
    const failures = [
      { commit: olderCommit, timestamp: new Date(Date.now() + 60_000).toISOString() },
      { commit: newerCommit, timestamp: new Date(Date.now() + 120_000).toISOString() },
    ];
    for (const failure of failures) {
      await writeFile(
        join(queue, failure.commit),
        JSON.stringify({ sha: failure.commit, queuedAt: failure.timestamp }),
      );
      await writeFile(
        join(queue, `${failure.commit}.result.json`),
        JSON.stringify({ exitCode: 1, timestamp: failure.timestamp, commit: failure.commit }),
      );
    }

    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect(result).toMatchObject({
      reason: "review-failed",
      failure: {
        source: "hook-queue",
        target: { head_commit: newerCommit },
        timestamp: failures[1]!.timestamp,
      },
    });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toEqual(result);
  });

  it("reports abandoned ownership and accepts a subsequently successful retry", async () => {
    const id = await reviewBranch();
    const { journal } = await startAttempt(id);
    journal.record({ type: "phase", phase: "provider-work", attempt: 1 });
    journal.close();
    const abandoned = await getReadiness({ projectRoot: root, base: "main" });
    expect(abandoned).toMatchObject({
      reason: "review-failed",
      failure: {
        source: "execution",
        kind: "abandoned-runner",
        execution_id: journal.executionId,
        target: { kind: "base", head_commit: head },
        terminal_outcome: "running",
        last_phase: "provider-work",
      },
    });
    expect(renderReadiness(abandoned)).toContain(`from base ${base} (merge base ${base})`);
    expect(renderReadiness(abandoned)).toContain("No live owner or terminal result is recorded.");
    await reviewBranch();
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      failure: null,
    });
  });
});

async function startAttempt(reviewId: string) {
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
  return { journal, assignment };
}
