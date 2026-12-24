import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createReviewExecutionTelemetry,
  type ReviewExecutionTelemetryEvent,
} from "../review/execution-telemetry.js";
import {
  UNKNOWN_REVIEW_EXECUTION_EVIDENCE,
  type ReviewExecutionEvidence,
} from "../review/execution-evidence.js";
import { ReviewerIdSchema } from "../review/ids.js";
import {
  captureReviewOperation,
  createUnavailableContextReviewOperation,
} from "../review/operation.js";
import {
  createRunningReviewExecutionProvenance,
  createSingleReviewAssignment,
} from "../review/provenance.js";
import { selectReasoningVariant } from "../review/reasoning.js";
import type { ReviewContext } from "../review/context.js";
import { closeStateDatabase, openStateDatabase } from "./db.js";
import { withFindingDatabase } from "./findings-query.js";
import { startReviewExecutionJournal } from "./review-execution-journal.js";
import { getReviewOperationById } from "./repositories/review-operations.js";
import { listReviewExecutionsByOperationId } from "./repositories/review-executions.js";
import { removeTempStateDir } from "./test-helpers.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(tempDirs.map((dir) => removeTempStateDir(dir)));
  tempDirs.length = 0;
});

describe("review execution journal", () => {
  it("ages executions from terminal time and leaves live executions untouched", async () => {
    const dir = await createTempDir();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-01T00:00:00.000Z"));
    const running = await startReviewExecutionJournal(dir, {
      operation: capturedOperation("op_long_running"),
      assignment: assignment(),
      telemetry: createReviewExecutionTelemetry(),
    });
    const finishing = await startReviewExecutionJournal(dir, {
      operation: capturedOperation("op_recent_finish"),
      assignment: assignment(),
      telemetry: createReviewExecutionTelemetry({
        clock: {
          read: () => ({
            wallTime: new Date().toISOString(),
            elapsedMs: Date.now() - Date.parse("2026-08-01T00:00:00.000Z"),
          }),
        },
      }),
    });
    try {
      vi.setSystemTime(new Date("2026-09-01T00:00:00.000Z"));
      finishing.finish({
        ...createRunningReviewExecutionProvenance(assignment()),
        terminalOutcome: "failed",
      });
      const state = await openStateDatabase(dir);
      try {
        expect(listReviewExecutionsByOperationId(state.db, "op_long_running")).toEqual([
          expect.objectContaining({ terminalOutcome: "running" }),
        ]);
        expect(listReviewExecutionsByOperationId(state.db, "op_recent_finish")).toEqual([
          expect.objectContaining({ terminalOutcome: "failed" }),
        ]);
      } finally {
        closeStateDatabase(state);
      }
    } finally {
      running.close();
      finishing.close();
    }
  });

  it("keeps finalization committed when cleanup rolls back", async () => {
    const dir = await createTempDir();
    for (let index = 0; index < 2; index++) {
      const journal = await startReviewExecutionJournal(dir, {
        operation: capturedOperation(`op_cleanup_failure_${index}`),
        assignment: assignment(),
        telemetry: createReviewExecutionTelemetry(),
        retention: { failed_execution_days: 0, failed_execution_limit: 1 },
      });
      try {
        if (index === 1) {
          const setup = await openStateDatabase(dir);
          setup.db.exec(`CREATE TRIGGER fail_cleanup BEFORE DELETE ON review_operations
            BEGIN SELECT RAISE(ABORT, 'injected cleanup failure'); END`);
          closeStateDatabase(setup);
        }
        expect(
          journal.finish({
            ...createRunningReviewExecutionProvenance(assignment()),
            terminalOutcome: "failed",
          }),
        ).toMatchObject({ terminalOutcome: "failed", ownerLease: null });
      } finally {
        journal.close();
      }
    }
    const state = await openStateDatabase(dir);
    try {
      for (let index = 0; index < 2; index++) {
        expect(listReviewExecutionsByOperationId(state.db, `op_cleanup_failure_${index}`)).toEqual([
          expect.objectContaining({ terminalOutcome: "failed", ownerLease: null }),
        ]);
      }
    } finally {
      closeStateDatabase(state);
    }
  });

  it("applies retention after journal finalization", async () => {
    const dir = await createTempDir();
    for (let index = 0; index < 4; index++) {
      const journal = await startReviewExecutionJournal(dir, {
        operation: capturedOperation(`op_retention_${index}`),
        assignment: assignment(),
        telemetry: createReviewExecutionTelemetry(),
        retention: { failed_execution_days: 0, failed_execution_limit: 2 },
      });
      try {
        journal.finish({
          ...createRunningReviewExecutionProvenance(assignment()),
          effectiveModel: null,
          sessionId: null,
          terminalOutcome: "failed",
        });
      } finally {
        journal.close();
      }
    }
    const state = await openStateDatabase(dir);
    try {
      expect(listReviewExecutionsByOperationId(state.db, "op_retention_0")).toEqual([]);
      expect(listReviewExecutionsByOperationId(state.db, "op_retention_2")).toHaveLength(1);
      expect(state.db.prepare("SELECT COUNT(*) AS count FROM review_executions").get()).toEqual({
        count: 2,
      });
    } finally {
      closeStateDatabase(state);
    }
  });

  it("persists running state before provider work and finalizes the same execution", async () => {
    const dir = await createTempDir();
    const operation = capturedOperation("op_running");
    const telemetry = createReviewExecutionTelemetry();
    telemetry.record({ type: "phase", phase: "context-build" });
    const journal = await startReviewExecutionJournal(dir, {
      operation,
      assignment: assignment(),
      telemetry,
    });

    const runningState = await openStateDatabase(dir);
    try {
      expect(listReviewExecutionsByOperationId(runningState.db, operation.id)).toEqual([
        expect.objectContaining({
          id: journal.executionId,
          operationId: operation.id,
          attemptNumber: 1,
          terminalOutcome: "running",
          ownerProcessId: process.pid,
          ownerLease: expect.objectContaining({
            schemaVersion: 1,
            port: expect.any(Number),
            token: expect.any(String),
          }),
          telemetry: expect.objectContaining({
            schemaVersion: 1,
            activePhase: "context-build",
            terminal: null,
          }),
        }),
      ]);
    } finally {
      closeStateDatabase(runningState);
    }

    journal.record({ type: "phase", phase: "protocol-check" });
    journal.record({ type: "phase", phase: "turn-start", attempt: 1 });
    journal.record({ type: "activity", activity: "provider" });
    const execution = journal.finish({
      cohortId: null,
      reviewerId: ReviewerIdSchema.parse("single"),
      role: "single",
      backend: "codex",
      requestedModel: "gpt-5.6-luna",
      effectiveModel: null,
      preferenceSource: { backend: "local", model: "local" },
      reasoningEffort: "high",
      sessionId: "thread-1",
      terminalOutcome: "timed-out",
    });
    journal.close();

    expect(execution).toMatchObject({
      id: journal.executionId,
      terminalOutcome: "timed-out",
      ownerProcessId: null,
      ownerLease: null,
      telemetry: {
        terminal: { outcome: "timed-out", phase: "turn-start" },
        activity: expect.objectContaining({ status: "active", count: 1 }),
      },
    });
  });

  it("captures the completed context on an already-running execution", async () => {
    const dir = await createTempDir();
    const operation = capturedOperation("op_context_capture");
    const pendingOperation = createUnavailableContextReviewOperation({
      targetRef: operation.targetRef,
      reviewInput: operation.input,
      depth: operation.depth,
      id: operation.id,
      createdAt: operation.createdAt,
    });
    const telemetry = createReviewExecutionTelemetry();
    telemetry.record({ type: "phase", phase: "context-build" });
    const journal = await startReviewExecutionJournal(dir, {
      operation: pendingOperation,
      assignment: assignment(),
      telemetry,
    });

    journal.captureContext(operation);

    const state = await openStateDatabase(dir);
    try {
      expect(getReviewOperationById(state.db, operation.id)).toEqual(operation);
      expect(listReviewExecutionsByOperationId(state.db, operation.id)).toEqual([
        expect.objectContaining({
          terminalOutcome: "running",
          contextManifestSha256: operation.contextManifestSha256,
        }),
      ]);
    } finally {
      closeStateDatabase(state);
      journal.close();
    }
  });

  it.each(["completed", "failed", "cancelled", "timed-out"] as const)(
    "round-trips evidence through a %s execution",
    async (terminalOutcome) => {
      const dir = await createTempDir();
      const operation = capturedOperation("op_evidence");
      const journal = await startReviewExecutionJournal(dir, {
        operation,
        assignment: assignment(),
        telemetry: createReviewExecutionTelemetry(),
      });
      const { policySha256, usage, ...observedFirst } = observedEvidence();
      journal.record({ type: "evidence", evidence: { policySha256 } });
      journal.record({ type: "evidence", evidence: observedFirst });
      journal.record({ type: "evidence", evidence: { usage } });
      journal.finish({
        ...createRunningReviewExecutionProvenance(assignment()),
        sessionId: "thread-1",
        terminalOutcome,
      });
      journal.close();

      const state = await openStateDatabase(dir);
      try {
        const [execution] = listReviewExecutionsByOperationId(state.db, operation.id);
        expect(execution?.terminalOutcome).toBe(terminalOutcome);
        expect(execution?.telemetry?.evidence).toEqual(observedEvidence());
      } finally {
        closeStateDatabase(state);
      }
    },
  );

  it("loads an execution stored before evidence existed with every fact unknown", async () => {
    const dir = await createTempDir();
    const operation = capturedOperation("op_before_evidence");
    const journal = await startReviewExecutionJournal(dir, {
      operation,
      assignment: assignment(),
      telemetry: createReviewExecutionTelemetry(),
    });
    journal.finish({
      ...createRunningReviewExecutionProvenance(assignment()),
      terminalOutcome: "failed",
    });
    journal.close();

    const state = await openStateDatabase(dir);
    try {
      state.db
        .prepare(
          "UPDATE review_executions SET telemetry_json = json_remove(telemetry_json, '$.evidence')",
        )
        .run();
      expect(
        listReviewExecutionsByOperationId(state.db, operation.id)[0]?.telemetry?.evidence,
      ).toEqual(UNKNOWN_REVIEW_EXECUTION_EVIDENCE);
    } finally {
      closeStateDatabase(state);
    }
  });

  it("stores only the sanitized telemetry contract", async () => {
    const dir = await createTempDir();
    const operation = capturedOperation("op_private");
    const telemetry = createReviewExecutionTelemetry();
    telemetry.record({ type: "phase", phase: "context-build" });
    const journal = await startReviewExecutionJournal(dir, {
      operation,
      assignment: assignment(),
      telemetry,
    });

    const event = {
      type: "activity",
      activity: "provider",
      prompt: "SECRET_PROMPT_BODY",
      source: "SECRET_SOURCE_TEXT",
      credential: "sk-secret",
      payload: { raw: "SECRET_PROVIDER_PAYLOAD" },
    } satisfies ReviewExecutionTelemetryEvent & {
      prompt: string;
      source: string;
      credential: string;
      payload: { raw: string };
    };
    journal.record(event);
    const usage = {
      tokens: {
        input: 1,
        output: 2,
        reasoning: 3,
        cache: { read: 4, write: null, note: "SECRET_CACHE_NOTE" },
        account: "SECRET_ACCOUNT",
      },
      cost: null,
      response: "SECRET_RAW_RESPONSE",
    };
    const evidence = {
      adapterVersion: "0.6.0",
      structuredOutput: { attempts: 1, acceptedAttempt: null, document: "SECRET_DOCUMENT" },
      usage,
      prompt: "SECRET_PROMPT_BODY",
      environment: { OPENAI_API_KEY: "sk-secret" },
    };
    journal.record({ type: "evidence", evidence });
    journal.finish({
      cohortId: null,
      reviewerId: ReviewerIdSchema.parse("single"),
      role: "single",
      backend: "codex",
      requestedModel: "gpt-5.6-luna",
      effectiveModel: null,
      preferenceSource: { backend: "local", model: "local" },
      reasoningEffort: "high",
      sessionId: "thread-1",
      terminalOutcome: "failed",
    });
    journal.close();

    const state = await openStateDatabase(dir);
    try {
      const row = state.db
        .prepare("SELECT telemetry_json AS telemetryJson FROM review_executions WHERE id = ?")
        .get(journal.executionId);
      const raw = JSON.stringify(row);
      expect(raw).not.toMatch(/SECRET|sk-secret|OPENAI_API_KEY/);
      expect(raw).toContain("0.6.0");
    } finally {
      closeStateDatabase(state);
    }
  });

  it.each(["provider", "tool"] as const)(
    "coalesces bursty %s activity writes and flushes the final count",
    async (activity) => {
      const dir = await createTempDir();
      const operation = capturedOperation(`op_${activity}_activity_flush`);
      const clock = manualTelemetryClock();
      const telemetry = createReviewExecutionTelemetry({ clock });
      telemetry.record({ type: "phase", phase: "turn-start", attempt: 1 });
      const journal = await startReviewExecutionJournal(dir, {
        operation,
        assignment: assignment(),
        telemetry,
      });

      journal.record({ type: "activity", activity });
      journal.record({ type: "activity", activity });
      clock.advanceTo(999);
      journal.record({ type: "activity", activity });

      const coalescedState = await openStateDatabase(dir);
      try {
        expect(
          listReviewExecutionsByOperationId(coalescedState.db, operation.id)[0]?.telemetry,
        ).toMatchObject({ activity: { count: 1 } });
        expect(journal.snapshot()).toMatchObject({ activity: { count: 3 } });
      } finally {
        closeStateDatabase(coalescedState);
      }

      clock.advanceTo(1_000);
      journal.record({ type: "activity", activity });
      journal.record({ type: "activity", activity });

      const intervalFlushedState = await openStateDatabase(dir);
      try {
        expect(
          listReviewExecutionsByOperationId(intervalFlushedState.db, operation.id)[0]?.telemetry,
        ).toMatchObject({ activity: { count: 4 } });
        expect(journal.snapshot()).toMatchObject({ activity: { count: 5 } });
      } finally {
        closeStateDatabase(intervalFlushedState);
      }

      const execution = journal.finish({
        cohortId: null,
        reviewerId: ReviewerIdSchema.parse("single"),
        role: "single",
        backend: "codex",
        requestedModel: "gpt-5.6-luna",
        effectiveModel: null,
        preferenceSource: { backend: "local", model: "local" },
        reasoningEffort: "high",
        sessionId: "thread-1",
        terminalOutcome: "completed",
      });
      journal.close();

      expect(execution.telemetry).toMatchObject({
        terminal: { outcome: "completed", phase: "completion" },
        transitions: expect.arrayContaining([expect.objectContaining({ phase: "completion" })]),
        activity: { count: 5, toolCount: activity === "tool" ? 5 : 0 },
      });
    },
  );

  it("flushes the first activity of a quick retry before coalescing its burst", async () => {
    const dir = await createTempDir();
    const operation = capturedOperation("op_retry_activity_flush");
    const telemetry = createReviewExecutionTelemetry({ clock: manualTelemetryClock() });
    telemetry.record({ type: "phase", phase: "turn-start", attempt: 1 });
    const journal = await startReviewExecutionJournal(dir, {
      operation,
      assignment: assignment(),
      telemetry,
    });

    journal.record({ type: "activity", activity: "provider" });
    journal.record({ type: "phase", phase: "validation-repair", attempt: 1 });
    journal.record({ type: "phase", phase: "turn-start", attempt: 2 });
    journal.record({ type: "phase", phase: "provider-work", attempt: 2 });
    journal.record({ type: "activity", activity: "provider" });
    journal.record({ type: "activity", activity: "provider" });

    const state = await openStateDatabase(dir);
    try {
      expect(listReviewExecutionsByOperationId(state.db, operation.id)[0]?.telemetry).toMatchObject(
        {
          activity: { count: 2 },
          provider: { window: { kind: "active", attempt: 2 } },
        },
      );
      expect(journal.snapshot()).toMatchObject({ activity: { count: 3 } });
    } finally {
      closeStateDatabase(state);
      journal.close();
    }
  });

  it("reconciles a dead process's running execution as interrupted on the next write open", async () => {
    const dir = await createTempDir();
    const operation = capturedOperation("op_stale");
    const telemetry = createReviewExecutionTelemetry();
    telemetry.record({ type: "phase", phase: "turn-start", attempt: 1 });
    const journal = await startReviewExecutionJournal(dir, {
      operation,
      assignment: assignment(),
      telemetry,
    });
    journal.record({ type: "evidence", evidence: observedEvidence() });
    journal.close();

    const stale = await openStateDatabase(dir);
    stale.db
      .prepare("UPDATE review_executions SET owner_process_id = ? WHERE id = ?")
      .run(2_147_483_647, journal.executionId);
    closeStateDatabase(stale);

    await withFindingDatabase(dir, () => undefined);

    const reconciled = await openStateDatabase(dir);
    try {
      expect(listReviewExecutionsByOperationId(reconciled.db, operation.id)).toEqual([
        expect.objectContaining({
          terminalOutcome: "interrupted",
          ownerProcessId: null,
          ownerLease: null,
          telemetry: expect.objectContaining({
            terminal: { outcome: "interrupted", phase: "turn-start", at: expect.any(String) },
            evidence: observedEvidence(),
          }),
        }),
      ]);
    } finally {
      closeStateDatabase(reconciled);
    }
  });

  it("keeps another execution running while its owner lease responds", async () => {
    const dir = await createTempDir();
    const operation = capturedOperation("op_live_owner");
    const telemetry = createReviewExecutionTelemetry();
    telemetry.record({ type: "phase", phase: "turn-start", attempt: 1 });
    const journal = await startReviewExecutionJournal(dir, {
      operation,
      assignment: assignment(),
      telemetry,
    });

    const nextTelemetry = createReviewExecutionTelemetry();
    nextTelemetry.record({ type: "phase", phase: "context-build" });
    const nextJournal = await startReviewExecutionJournal(dir, {
      operation: capturedOperation("op_while_owner_live"),
      assignment: assignment(),
      telemetry: nextTelemetry,
    });

    const state = await openStateDatabase(dir);
    try {
      expect(listReviewExecutionsByOperationId(state.db, operation.id)).toEqual([
        expect.objectContaining({
          terminalOutcome: "running",
          ownerProcessId: process.pid,
          ownerLease: expect.objectContaining({ schemaVersion: 1 }),
        }),
      ]);
    } finally {
      closeStateDatabase(state);
      nextJournal.close();
      journal.close();
    }
  });

  it("keeps a migrated v8 execution running while its legacy PID is live", async () => {
    const dir = await createTempDir();
    const operation = capturedOperation("op_live_v8_owner");
    const telemetry = createReviewExecutionTelemetry();
    telemetry.record({ type: "phase", phase: "turn-start", attempt: 1 });
    const journal = await startReviewExecutionJournal(dir, {
      operation,
      assignment: assignment(),
      telemetry,
    });

    const migrated = await openStateDatabase(dir);
    migrated.db
      .prepare("UPDATE review_executions SET owner_lease_json = NULL WHERE id = ?")
      .run(journal.executionId);
    closeStateDatabase(migrated);

    const nextTelemetry = createReviewExecutionTelemetry();
    nextTelemetry.record({ type: "phase", phase: "context-build" });
    const nextJournal = await startReviewExecutionJournal(dir, {
      operation: capturedOperation("op_while_v8_owner_live"),
      assignment: assignment(),
      telemetry: nextTelemetry,
    });

    const state = await openStateDatabase(dir);
    try {
      expect(listReviewExecutionsByOperationId(state.db, operation.id)).toEqual([
        expect.objectContaining({
          terminalOutcome: "running",
          ownerProcessId: process.pid,
          ownerLease: null,
        }),
      ]);
    } finally {
      closeStateDatabase(state);
      nextJournal.close();
      journal.close();
    }
  });

  it("reconciles a running execution when its owner lease ended but the PID is still live", async () => {
    const dir = await createTempDir();
    const operation = capturedOperation("op_reused_pid");
    const telemetry = createReviewExecutionTelemetry();
    telemetry.record({ type: "phase", phase: "turn-start", attempt: 1 });
    const journal = await startReviewExecutionJournal(dir, {
      operation,
      assignment: assignment(),
      telemetry,
    });
    journal.close();

    const nextTelemetry = createReviewExecutionTelemetry();
    nextTelemetry.record({ type: "phase", phase: "context-build" });
    const nextJournal = await startReviewExecutionJournal(dir, {
      operation: capturedOperation("op_after_pid_reuse"),
      assignment: assignment(),
      telemetry: nextTelemetry,
    });
    nextJournal.close();

    const reconciled = await openStateDatabase(dir);
    try {
      expect(listReviewExecutionsByOperationId(reconciled.db, operation.id)).toEqual([
        expect.objectContaining({
          terminalOutcome: "interrupted",
          ownerProcessId: null,
          ownerLease: null,
        }),
      ]);
    } finally {
      closeStateDatabase(reconciled);
    }
  });
});

function observedEvidence(): ReviewExecutionEvidence {
  return {
    runtimeVersion: "0.147.0",
    adapterVersion: "0.6.0",
    promptSha256: "a".repeat(64),
    policySha256: "b".repeat(64),
    structuredOutput: { attempts: 2, acceptedAttempt: null },
    usage: {
      tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: null } },
      cost: null,
    },
  };
}

function assignment() {
  return createSingleReviewAssignment(
    {
      backend: "codex",
      requestedModel: "gpt-5.6-luna",
      source: { backend: "local", model: "local" },
    },
    selectReasoningVariant("high"),
  );
}

function capturedOperation(id: string) {
  const snapshot = {
    root: "/repo",
    target: { kind: "staged" } as const,
    baseCommit: null,
    mergeBaseCommit: null,
    targetCommit: null,
    diff: {
      files: [{ path: "src/app.ts", additions: 1, deletions: 0, status: "modified" as const }],
      raw: "diff --git a/src/app.ts b/src/app.ts",
      summary: "",
    },
    source: {
      kind: "worktree" as const,
      async read() {
        return { status: "skipped" as const, reason: "unused" };
      },
      async readStart() {
        return undefined;
      },
      async *readModules() {},
      async listModules() {
        return new Map();
      },
    },
  };
  const context: ReviewContext = {
    target: snapshot.target,
    depth: "default",
    diff: snapshot.diff,
    changedFiles: [],
    skippedFiles: [],
    relatedFiles: [],
    references: [],
    diagnostics: [],
    degradations: [],
  };
  return captureReviewOperation({
    snapshot,
    context,
    renderedContext: { text: "captured context", degradations: [] },
    id,
    createdAt: "2026-09-01T20:00:00.000Z",
  });
}

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "diffowl-execution-journal-"));
  tempDirs.push(dir);
  await mkdir(dir, { recursive: true });
  return dir;
}

function manualTelemetryClock() {
  const startedAtMs = Date.parse("2026-08-01T00:00:00.000Z");
  let elapsedMs = 0;
  return {
    read: () => ({
      wallTime: new Date(startedAtMs + elapsedMs).toISOString(),
      elapsedMs,
    }),
    advanceTo(nextElapsedMs: number) {
      elapsedMs = nextElapsedMs;
    },
  };
}
