import { describe, expect, it, vi } from "vitest";
import type { AssignedReviewExecutor } from "./types.js";
import { ReviewExecutionIdSchema, ReviewOperationIdSchema, ReviewerIdSchema } from "./ids.js";
import { ReviewCancelledError, ReviewInputTooLargeError, ReviewTimeoutError } from "./errors.js";
import { renderReviewContextDocument } from "./context-render.js";
import {
  createSingleReviewAssignment,
  type ReviewExecutionRuntimeProvenance,
} from "./provenance.js";
import { selectReasoningVariant } from "./reasoning.js";
import {
  defaultReviewPipelineDeps,
  resolveTargetCommit,
  runReviewPipeline,
  runReviewSkipChecks,
} from "./run.js";
import {
  codeFile,
  completedRuntimeProvenance,
  config,
  docFile,
  makeDeps,
  makeFinding,
  makeReviewContext,
  makeSnapshot,
  persisted,
  skipInput,
} from "./run.test-support.js";

describe("resolveTargetCommit", () => {
  it("resolves refs for each target kind", async () => {
    const resolveCommit = vi.fn(async () => "def456");

    await expect(resolveTargetCommit({ kind: "staged" }, resolveCommit)).resolves.toBeNull();
    expect(resolveCommit).not.toHaveBeenCalled();
    await expect(resolveTargetCommit({ kind: "last-commit" }, resolveCommit)).resolves.toBe(
      "def456",
    );
    expect(resolveCommit).toHaveBeenCalledWith("HEAD");
    await expect(
      resolveTargetCommit({ kind: "commit", ref: "feature-base" }, resolveCommit),
    ).resolves.toBe("def456");
    expect(resolveCommit).toHaveBeenCalledWith("feature-base");
    await expect(resolveTargetCommit({ kind: "base", ref: "main" }, resolveCommit)).resolves.toBe(
      "def456",
    );
    expect(resolveCommit).toHaveBeenCalledWith("HEAD");
  });
});

describe("runReviewSkipChecks", () => {
  it("records file exclusions even when skip_doc_only would also skip the diff", async () => {
    const target = { kind: "base", ref: "main" } as const;
    const deps = makeDeps(makeSnapshot([docFile()], target));
    const input = skipInput(deps.executor, {
      target,
      config: { ...config, exclude: ["**/*.md"], skip_doc_only: true },
    });
    expect(await runReviewSkipChecks(input, deps)).toMatchObject({
      kind: "skipped",
      reason: "all-files-excluded",
    });
  });

  it("continues when an included file follows an excluded one", async () => {
    const deps = makeDeps(makeSnapshot([{ ...codeFile(), path: "pnpm-lock.yaml" }, codeFile()]));
    expect(await runReviewSkipChecks(skipInput(deps.executor), deps)).toMatchObject({
      kind: "continue",
    });
  });

  it("does not skip a truncated diff whose visible files are documentation", async () => {
    const snapshot = makeSnapshot([docFile()]);
    snapshot.diff.diagnostics = ["Git diff output exceeded 2 MB"];
    const deps = makeDeps(snapshot);
    const outcome = await runReviewSkipChecks(skipInput(deps.executor), deps);
    expect(outcome.kind).toBe("continue");
    expect(deps.persistSkippedReview).not.toHaveBeenCalled();
  });

  it("returns a non-persisted empty-diff outcome when persistence is not requested", async () => {
    const deps = makeDeps(makeSnapshot([]));
    const inputTimings = [{ phase: "preflight", label: "Preflight", ms: 1 }];

    const outcome = await runReviewSkipChecks(
      skipInput(deps.executor, { timings: inputTimings }),
      deps,
    );

    expect(outcome).toEqual({ kind: "empty-diff", timings: inputTimings });
    expect(outcome.kind === "empty-diff" ? outcome.timings : null).not.toBe(inputTimings);
    expect(inputTimings).toEqual([{ phase: "preflight", label: "Preflight", ms: 1 }]);
    expect(deps.persistSkippedReview).not.toHaveBeenCalled();
  });

  it("persists empty-diff skipped outcomes when requested", async () => {
    const deps = makeDeps(makeSnapshot([]));

    const outcome = await runReviewSkipChecks(
      skipInput(deps.executor, { persistEmptyDiff: true }),
      deps,
    );

    expect(outcome).toMatchObject({ kind: "skipped", reason: "empty-diff" });
    expect(deps.persistSkippedReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({
        operation: expect.objectContaining({
          input: {
            targetKind: "staged",
            baseCommit: null,
            mergeBaseCommit: null,
            headCommit: null,
            diffHash: "hash",
          },
        }),
        reasoning: null,
        sessionId: "",
        skippedReason: "empty-diff",
        summary: "No staged changes to review.",
      }),
    );
  });

  it("persists empty branch diffs with their captured target identity", async () => {
    const target = { kind: "base", ref: "main" } as const;
    const deps = makeDeps(makeSnapshot([], target));
    vi.mocked(deps.mapReviewTarget).mockReturnValue({ targetRef: "main" });

    const outcome = await runReviewSkipChecks(
      { ...skipInput(deps.executor, { persistEmptyDiff: true }), target },
      deps,
    );

    expect(outcome).toMatchObject({ kind: "skipped", reason: "empty-diff" });
    expect(deps.persistSkippedReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({
        operation: expect.objectContaining({
          targetRef: "main",
          input: expect.objectContaining({
            targetKind: "base",
            headCommit: "abc123",
          }),
        }),
        summary: "No committed branch changes to review.",
      }),
    );
    expect(deps.executor.execute).not.toHaveBeenCalled();
  });

  it("records a documentation-only skipped review without coverage", async () => {
    const deps = makeDeps(
      makeSnapshot([
        { ...docFile(), additions: 4, deletions: 1 },
        { ...docFile(), path: "docs/usage.md", additions: 12 },
      ]),
    );
    const inputTimings = [{ phase: "preflight", label: "Preflight", ms: 1 }];

    const outcome = await runReviewSkipChecks(
      skipInput(deps.executor, { timings: inputTimings }),
      deps,
    );

    expect(outcome).toMatchObject({
      kind: "skipped",
      reason: "documentation-only",
    });
    expect(outcome.kind === "skipped" ? outcome.timings : null).not.toBe(inputTimings);
    expect(inputTimings).toEqual([{ phase: "preflight", label: "Preflight", ms: 1 }]);
    expect(deps.persistSkippedReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({ skippedReason: "documentation-only", coverage: null }),
    );
  });

  it("persists the commit captured by a doc-only snapshot", async () => {
    const target = { kind: "commit", ref: "HEAD~1" } as const;
    const snapshot = {
      ...makeSnapshot([docFile()], target),
      baseCommit: "first-parent",
    };
    const deps = makeDeps(snapshot);
    vi.mocked(deps.mapReviewTarget).mockReturnValue({ targetRef: "HEAD~1" });

    await runReviewSkipChecks({ ...skipInput(deps.executor), target }, deps);

    expect(deps.resolveTargetCommit).not.toHaveBeenCalled();
    expect(deps.persistSkippedReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({
        operation: expect.objectContaining({
          input: expect.objectContaining({ headCommit: "abc123" }),
        }),
      }),
    );
  });
});

describe("runReviewPipeline", () => {
  it.each([
    { files: [], persistEmptyDiff: false, expected: { kind: "empty-diff" } },
    { files: [], persistEmptyDiff: true, expected: { kind: "skipped", reason: "empty-diff" } },
    {
      files: [{ ...codeFile(), path: "pnpm-lock.yaml" }],
      persistEmptyDiff: false,
      expected: { kind: "skipped", reason: "all-files-excluded" },
    },
    {
      files: [docFile()],
      persistEmptyDiff: false,
      expected: { kind: "skipped", reason: "documentation-only" },
    },
  ])(
    "skips without executing a provider: $expected",
    async ({ files, persistEmptyDiff, expected }) => {
      const deps = makeDeps(makeSnapshot(files));

      await expect(
        runReviewPipeline(skipInput(deps.executor, { persistEmptyDiff }), deps),
      ).resolves.toMatchObject(expected);

      expect(deps.executor.execute).not.toHaveBeenCalled();
      expect(deps.startReviewExecutionJournal).not.toHaveBeenCalled();
      expect(deps.buildReviewContextFromDiff).not.toHaveBeenCalled();
    },
  );

  it.each([{ files: [] }, { files: [codeFile()] }])(
    "rejects a truncated diff with no included patch (visible files: $files)",
    async ({ files }) => {
      const snapshot = makeSnapshot(files);
      snapshot.diff.diagnostics = ["Git diff output exceeded 2 MB"];
      const deps = makeDeps(snapshot);
      deps.buildReviewContextFromDiff = defaultReviewPipelineDeps.buildReviewContextFromDiff;
      const input = skipInput(deps.executor, {
        config: { ...config, exclude: ["src/**"] },
        persistEmptyDiff: true,
      });
      await expect(runReviewPipeline(input, deps)).rejects.toThrow(/truncated/);
      expect(deps.executor.execute).not.toHaveBeenCalled();
      expect(deps.persistSkippedReview).not.toHaveBeenCalled();
      expect(deps.persistCanonicalReview).not.toHaveBeenCalled();
    },
  );

  it("persists the resolved base ref and reviewed HEAD from the loaded snapshot", async () => {
    const snapshot = Object.assign(
      makeSnapshot([codeFile()], { kind: "base", ref: "origin/main" }),
      { targetCommit: "captured-head" },
    );
    const deps = makeDeps(snapshot);
    vi.mocked(deps.mapReviewTarget).mockReturnValue({
      targetRef: "origin/main",
    });
    vi.mocked(deps.resolveTargetCommit).mockResolvedValue("moved-head");

    await runReviewPipeline(
      {
        ...skipInput(deps.executor),
        target: { kind: "base" },
        config: { ...config, skip_doc_only: false },
      },
      deps,
    );

    expect(deps.mapReviewTarget).toHaveBeenCalledWith({ kind: "base", ref: "origin/main" });
    expect(deps.resolveTargetCommit).not.toHaveBeenCalled();
    expect(deps.persistCanonicalReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({
        operation: expect.objectContaining({
          targetRef: "origin/main",
          input: expect.objectContaining({
            targetKind: "base",
            headCommit: "captured-head",
          }),
        }),
      }),
    );
  });

  it("returns a completed outcome with filtered counts, persistence, and report path", async () => {
    const snapshot = Object.assign(
      makeSnapshot([codeFile()], { kind: "base", ref: "origin/main" }),
      { targetCommit: "captured-head" },
    );
    snapshot.source = { ...snapshot.source, kind: "git-commit", sha: snapshot.targetCommit };
    const deps = makeDeps(snapshot);
    const inputTimings = [{ phase: "preflight", label: "Preflight", ms: 1 }];
    const kept = makeFinding("src/app.ts");
    const outside = makeFinding("src/other.ts");
    const provenance = {
      cohortId: null,
      reviewerId: ReviewerIdSchema.parse("single"),
      role: "single" as const,
      backend: "codex" as const,
      requestedModel: "gpt-5.6-luna",
      effectiveModel: "resolved-model",
      preferenceSource: { backend: "local" as const, model: "local" as const },
      reasoningEffort: "max" as const,
      sessionId: "session",
      terminalOutcome: "completed" as const,
    };
    const persistedExecution = {
      ...provenance,
      schemaVersion: 4 as const,
      contextManifestSha256: "context-hash",
      input: {
        targetKind: "base" as const,
        baseCommit: "resolved-base",
        mergeBaseCommit: "merge-base",
        headCommit: "captured-head",
        diffHash: "hash",
      },
      id: ReviewExecutionIdSchema.parse("exe_1"),
      operationId: ReviewOperationIdSchema.parse("op_test"),
      createdAt: "2026-08-21T00:00:00.000Z",
      updatedAt: "2026-08-21T00:00:00.000Z",
      attemptNumber: 1,
      ownerProcessId: null,
      ownerLease: null,
      telemetry: null,
    };
    vi.mocked(deps.executor.execute).mockResolvedValue({
      review: {
        report: {
          summary: "summary",
          findings: [kept, outside],
          timings: [{ phase: "model", label: "Model", ms: 7 }],
        },
        sessionId: "session",
      },
      timings: [],
      effectiveModel: "resolved-model",
      runtimeProvenance: provenance,
    });
    vi.mocked(deps.filterFindingsByChangedFiles).mockReturnValue({
      findings: [kept],
      suppressed: [outside],
    });
    vi.mocked(deps.persistCanonicalReview).mockResolvedValue({
      ...persisted,
      execution: persistedExecution,
      actionableFindings: [kept],
    });
    vi.mocked(deps.enrichReviewFindingsWithDurableMetadata).mockImplementation((findings) =>
      findings.map((finding) => ({
        ...finding,
        durable: {
          id: "fnd_1",
          classification: "new",
          status: "open",
        },
      })),
    );

    const outcome = await runReviewPipeline(
      skipInput(deps.executor, { timings: inputTimings }),
      deps,
    );

    expect(outcome).toMatchObject({
      kind: "completed",
      sessionId: "session",
      effectiveModel: "resolved-model",
      execution: expect.objectContaining({
        id: "exe_attempt",
        terminalOutcome: "completed",
        telemetry: expect.objectContaining({
          terminal: expect.objectContaining({ outcome: "completed" }),
        }),
      }),
      suppressed: { outsideChangedFiles: [outside], belowConfidence: 0 },
    });
    expect(outcome.kind === "completed" ? outcome.report.findings[0]?.durable?.id : null).toBe(
      "fnd_1",
    );
    expect(inputTimings).toEqual([{ phase: "preflight", label: "Preflight", ms: 1 }]);
    expect(outcome.kind === "completed" ? outcome.timings : []).toEqual(
      expect.arrayContaining([
        { phase: "preflight", label: "Preflight", ms: 1 },
        expect.objectContaining({ phase: "context-build" }),
      ]),
    );
    expect(deps.persistCanonicalReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({
        operation: expect.objectContaining({
          input: {
            targetKind: "base",
            baseCommit: "resolved-base",
            mergeBaseCommit: "merge-base",
            headCommit: "captured-head",
            diffHash: "hash",
          },
        }),
        source: {
          kind: "running-execution",
          executionId: "exe_attempt",
          execution: provenance,
          telemetry: expect.objectContaining({ activePhase: "persistence" }),
        },
        findings: [kept],
        diagnostics: ["excluded summary"],
        coverage: {
          inputVerified: true,
          policySha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      }),
    );
  });

  it("returns candidates outside the changed files without making them findings", async () => {
    const deps = makeDeps(makeSnapshot([codeFile()]));
    deps.filterFindingsByChangedFiles = defaultReviewPipelineDeps.filterFindingsByChangedFiles;
    const kept = makeFinding("src/app.ts");
    const stale = {
      ...makeFinding("src/integrations/agent-path.ts"),
      line: 42,
      title: "Agent guidance still says deferred findings cannot be reopened",
      body: "This change made deferred findings reopenable, but the agent path text was not updated.",
    };
    vi.mocked(deps.executor.execute).mockResolvedValue({
      review: { report: { summary: "summary", findings: [kept, stale] }, sessionId: "session" },
      timings: [],
      runtimeProvenance: completedRuntimeProvenance("session"),
    });
    vi.mocked(deps.persistCanonicalReview).mockResolvedValue({
      ...persisted,
      actionableFindings: [kept],
    });

    const outcome = await runReviewPipeline(skipInput(deps.executor, { verbose: false }), deps);

    expect(outcome.kind === "completed" ? outcome.suppressed.outsideChangedFiles : []).toEqual([
      stale,
    ]);
    expect(deps.persistCanonicalReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({ findings: [kept] }),
    );
    expect(outcome.kind === "completed" ? outcome.report.outsideChangedFiles : []).toEqual([stale]);
  });

  it("persists an input-coverage diagnostic for a truncated required diff", async () => {
    const snapshot = Object.assign(
      makeSnapshot([codeFile()], { kind: "base", ref: "origin/main" }),
      { targetCommit: "captured-head" },
    );
    snapshot.source = { ...snapshot.source, kind: "git-commit", sha: snapshot.targetCommit };
    const deps = makeDeps(snapshot);
    deps.captureReviewOperation = defaultReviewPipelineDeps.captureReviewOperation;
    vi.mocked(deps.renderReviewContextDocument).mockReturnValue({
      text: "context",
      degradations: [{ code: "render-diff-truncated", count: 1 }],
    });
    vi.mocked(deps.persistCanonicalReview).mockImplementation(async (_dir, input) => ({
      ...persisted,
      diagnostics: input.diagnostics,
    }));

    const outcome = await runReviewPipeline(skipInput(deps.executor), deps);

    expect(outcome.kind).toBe("completed");
    expect(deps.persistCanonicalReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({
        diagnostics: [
          expect.stringContaining("Review input is incomplete: render-diff-truncated=1"),
        ],
        coverage: { inputVerified: false, policySha256: expect.any(String) },
      }),
    );
    if (outcome.kind === "completed") {
      expect(outcome.report.diagnostics).toEqual([
        expect.stringContaining("Review input is incomplete: render-diff-truncated=1"),
      ]);
    }
  });

  it("preserves the selected executor's assignment and runtime provenance", async () => {
    const deps = makeDeps(makeSnapshot([codeFile()]));
    const selectedExecutor: AssignedReviewExecutor = {
      assignment: createSingleReviewAssignment(
        {
          backend: "codex",
          requestedModel: "gpt-5.4-mini",
          source: { backend: "command", model: "command" },
        },
        selectReasoningVariant("max"),
      ),
      execute: vi.fn(async () => ({
        review: {
          report: { summary: "selected", findings: [] },
          sessionId: "selected-session",
        },
        timings: [],
        effectiveModel: "gpt-5.4-mini",
        runtimeProvenance: {
          cohortId: null,
          reviewerId: ReviewerIdSchema.parse("single"),
          role: "single",
          backend: "codex",
          requestedModel: "gpt-5.4-mini",
          effectiveModel: "gpt-5.4-mini",
          preferenceSource: { backend: "command", model: "command" },
          reasoningEffort: "max",
          sessionId: "selected-session",
          terminalOutcome: "completed",
        } satisfies ReviewExecutionRuntimeProvenance,
      })),
    };

    const outcome = await runReviewPipeline(skipInput(selectedExecutor), deps);

    expect(deps.executor.execute).not.toHaveBeenCalled();
    expect(selectedExecutor.execute).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({
      kind: "completed",
      sessionId: "selected-session",
      effectiveModel: "gpt-5.4-mini",
    });
    expect(deps.startReviewExecutionJournal).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({ assignment: selectedExecutor.assignment }),
    );
    expect(deps.persistCanonicalReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({
        source: expect.objectContaining({
          execution: expect.objectContaining({
            backend: "codex",
            requestedModel: "gpt-5.4-mini",
            preferenceSource: { backend: "command", model: "command" },
            reasoningEffort: "max",
          }),
        }),
      }),
    );
  });

  it("passes the pipeline cancellation signal and status sink to its executor", async () => {
    const deps = makeDeps(makeSnapshot([codeFile()]));
    const signal = new AbortController().signal;
    const onStatus = vi.fn();

    await runReviewPipeline(skipInput(deps.executor, { signal, onStatus }), deps);

    expect(deps.executor.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        onStatus,
        review: expect.objectContaining({ signal }),
      }),
    );
  });

  it("passes the reviewed changed files, not the raw diff, to its executor", async () => {
    const deps = makeDeps(makeSnapshot([docFile(), codeFile()]));

    await runReviewPipeline(skipInput(deps.executor), deps);

    expect(deps.executor.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        review: expect.objectContaining({ changedFiles: ["src/app.ts"] }),
      }),
    );
  });

  it.each([
    [new ReviewCancelledError("cancelled"), "cancelled"],
    [new ReviewTimeoutError("timed out"), "timed-out"],
    [new Error("backend failed"), "failed"],
  ] as const)(
    "persists an unsuccessful assigned execution as %s before rethrowing",
    async (error, terminalOutcome) => {
      const deps = makeDeps(makeSnapshot([codeFile()]));
      deps.executor = {
        assignment: createSingleReviewAssignment(
          {
            backend: "codex",
            requestedModel: "gpt-5.6-luna",
            source: { backend: "local", model: "local" },
          },
          selectReasoningVariant("max"),
        ),
        execute: vi.fn(async () => Promise.reject(error)),
      };

      await expect(runReviewPipeline(skipInput(deps.executor), deps)).rejects.toBe(error);

      expect(deps.journal.finish).toHaveBeenCalledWith(
        expect.objectContaining({
          backend: "codex",
          reviewerId: "single",
          terminalOutcome,
        }),
      );
      expect(deps.journal.close).toHaveBeenCalledOnce();
      expect(deps.persistCanonicalReview).not.toHaveBeenCalled();
      if (terminalOutcome === "timed-out") {
        expect(error.message).toContain("Active phase: protocol check");
        expect(error.message).toContain("no provider activity was observed");
      }
    },
  );

  it("persists non-Error throws as failed attempts without replacing the thrown value", async () => {
    const deps = makeDeps(makeSnapshot([codeFile()]));
    const thrownValue = "backend rejected the review";
    deps.executor = {
      assignment: createSingleReviewAssignment(
        {
          backend: "codex",
          requestedModel: "gpt-5.6-luna",
          source: { backend: "local", model: "local" },
        },
        selectReasoningVariant("max"),
      ),
      execute: vi.fn(async () => Promise.reject(thrownValue)),
    };

    await expect(runReviewPipeline(skipInput(deps.executor), deps)).rejects.toBe(thrownValue);

    expect(deps.journal.finish).toHaveBeenCalledWith(
      expect.objectContaining({ terminalOutcome: "failed" }),
    );
  });

  it("preserves the review failure when terminal-attempt persistence also fails", async () => {
    const deps = makeDeps(makeSnapshot([codeFile()]));
    const reviewError = new ReviewCancelledError("cancelled");
    const onWarning = vi.fn();
    deps.executor = {
      assignment: createSingleReviewAssignment(
        {
          backend: "codex",
          requestedModel: "gpt-5.6-luna",
          source: { backend: "local", model: "local" },
        },
        selectReasoningVariant("max"),
      ),
      execute: vi.fn(async () => Promise.reject(reviewError)),
    };
    deps.journal.finish = vi.fn(() => {
      throw new Error("database is locked");
    });

    await expect(runReviewPipeline(skipInput(deps.executor, { onWarning }), deps)).rejects.toBe(
      reviewError,
    );
    expect(onWarning).toHaveBeenCalledWith(
      "Review failed, and its terminal outcome could not be persisted.",
    );
  });

  it("emits backend diagnostics through the runtime warning sink", async () => {
    const deps = makeDeps(makeSnapshot([codeFile()]));
    vi.mocked(deps.executor.execute).mockImplementation(async (options) => {
      expect(options.onWarning).toBeTypeOf("function");
      options.onWarning?.("Selected reasoning variant is unavailable.");
      return {
        review: {
          report: {
            summary: "summary",
            findings: [],
            diagnostics: ["Selected reasoning variant is unavailable."],
          },
          sessionId: "session",
        },
        timings: [],
        runtimeProvenance: completedRuntimeProvenance("session"),
      };
    });
    const warnings: string[] = [];

    await runReviewPipeline(
      { ...skipInput(deps.executor), onWarning: (message) => warnings.push(message) },
      deps,
    );

    expect(warnings).toEqual(["Selected reasoning variant is unavailable."]);
  });

  it("appends executor timings without mutating provider report timings", async () => {
    const deps = makeDeps(makeSnapshot([codeFile()]));
    const reportTimings = [{ phase: "model", label: "Model", ms: 7 }];
    vi.mocked(deps.executor.execute).mockResolvedValue({
      review: {
        report: {
          summary: "summary",
          findings: [makeFinding("src/app.ts")],
          timings: reportTimings,
        },
        sessionId: "session-timing",
      },
      timings: [{ phase: "executor", label: "Review runtime", ms: 11 }],
      runtimeProvenance: completedRuntimeProvenance("session-timing"),
    });

    const outcome = await runReviewPipeline(skipInput(deps.executor), deps);

    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    expect(outcome.report.timings).toEqual(reportTimings);
    expect(outcome.timings.map((timing) => timing.phase)).toEqual([
      "review-checkout",
      "context-build",
      "context-render",
      "executor",
      "persist-state",
      "model",
    ]);
    expect(deps.persistCanonicalReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({
        timings: expect.arrayContaining([{ phase: "executor", label: "Review runtime", ms: 11 }]),
      }),
    );
  });

  it("keeps findings but not coverage when the checkout cannot be read after the review", async () => {
    const deps = makeDeps(makeSnapshot([codeFile()], { kind: "commit", ref: "abc123" }));
    const finding = makeFinding("src/app.ts");
    vi.mocked(deps.executor.execute).mockResolvedValue({
      review: { report: { summary: "summary", findings: [finding] }, sessionId: "session" },
      timings: [],
      runtimeProvenance: completedRuntimeProvenance("session"),
    });
    vi.mocked(deps.readReviewCheckout)
      .mockResolvedValueOnce({ head: "abc123", status: "" })
      .mockRejectedValueOnce(new Error("checkout is gone"));

    await runReviewPipeline(skipInput(deps.executor), deps);

    expect(deps.persistCanonicalReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({
        findings: [finding],
        coverage: expect.objectContaining({ inputVerified: false }),
        diagnostics: [expect.stringContaining("its input is unverified")],
      }),
    );
  });

  it.each(["finish", "close"] as const)(
    "returns a saved review when journal %s fails",
    async (step) => {
      const deps = makeDeps(makeSnapshot([codeFile()]));
      deps.filterFindingsByChangedFiles = defaultReviewPipelineDeps.filterFindingsByChangedFiles;
      const outside = makeFinding("docs/guide.md");
      const onWarning = vi.fn();
      vi.mocked(deps.executor.execute).mockResolvedValue({
        review: { report: { summary: "summary", findings: [outside] }, sessionId: "session" },
        timings: [],
        runtimeProvenance: completedRuntimeProvenance("session"),
      });
      deps.journal[step] = vi.fn(() => {
        throw new Error("database is locked");
      });

      const outcome = await runReviewPipeline(skipInput(deps.executor, { onWarning }), deps);

      expect(outcome).toMatchObject({
        kind: "completed",
        report: { outsideChangedFiles: [outside] },
      });
      expect(onWarning).toHaveBeenCalledWith(expect.stringContaining("database is locked"));
      expect(deps.journal.close).toHaveBeenCalled();
    },
  );

  it("qualifies same-named methods by their enclosing class in persistence context", async () => {
    const snapshot = makeSnapshot([codeFile()]);
    const deps = makeDeps(snapshot);
    const first = { ...makeFinding("src/app.ts"), line: 10 };
    const second = { ...first, line: 30 };
    vi.mocked(deps.executor.execute).mockResolvedValue({
      review: {
        report: { summary: "summary", findings: [first, second] },
        sessionId: "session-symbols",
      },
      timings: [],
      runtimeProvenance: completedRuntimeProvenance("session-symbols"),
    });
    vi.mocked(deps.buildReviewContextFromDiff).mockResolvedValue({
      ...makeReviewContext(snapshot),
      changedFiles: [
        {
          ...makeReviewContext(snapshot).changedFiles[0]!,
          astSymbols: [
            { name: "A", kind: "class", startLine: 1, endLine: 20, text: "", truncated: false },
            {
              name: "handle",
              kind: "method",
              startLine: 5,
              endLine: 15,
              text: "",
              truncated: false,
            },
            { name: "B", kind: "class", startLine: 21, endLine: 40, text: "", truncated: false },
            {
              name: "handle",
              kind: "method",
              startLine: 25,
              endLine: 35,
              text: "",
              truncated: false,
            },
          ],
        },
      ],
    });

    await runReviewPipeline(skipInput(deps.executor), deps);

    const persistInput = vi.mocked(deps.persistCanonicalReview).mock.calls.at(-1)?.[1];
    expect(persistInput).toEqual(
      expect.objectContaining({
        symbolKeys: ["ts-v1|class:A/method:handle", "ts-v1|class:B/method:handle"],
      }),
    );
  });

  it("preserves repeated nested symbol segments in persistence context", async () => {
    const snapshot = makeSnapshot([codeFile()]);
    const deps = makeDeps(snapshot);
    const finding = { ...makeFinding("src/app.ts"), line: 10 };
    vi.mocked(deps.executor.execute).mockResolvedValue({
      review: {
        report: { summary: "summary", findings: [finding] },
        sessionId: "session-nested-symbols",
      },
      timings: [],
      runtimeProvenance: completedRuntimeProvenance("session-nested-symbols"),
    });
    vi.mocked(deps.buildReviewContextFromDiff).mockResolvedValue({
      ...makeReviewContext(snapshot),
      changedFiles: [
        {
          ...makeReviewContext(snapshot).changedFiles[0]!,
          astSymbols: [
            {
              name: "handle",
              kind: "method",
              startLine: 1,
              endLine: 20,
              text: "",
              truncated: false,
            },
            {
              name: "handle",
              kind: "method",
              startLine: 5,
              endLine: 15,
              text: "",
              truncated: false,
            },
          ],
        },
      ],
    });

    await runReviewPipeline(skipInput(deps.executor), deps);

    const persistInput = vi.mocked(deps.persistCanonicalReview).mock.calls.at(-1)?.[1];
    expect(persistInput).toEqual(
      expect.objectContaining({
        symbolKeys: ["ts-v1|method:handle/method:handle"],
      }),
    );
  });

  it("sends supplemental context only within the provider input limit", async () => {
    const snapshot = makeSnapshot([codeFile()]);
    const deps = makeDeps(snapshot);
    deps.renderReviewContextDocument = renderReviewContextDocument;
    vi.mocked(deps.buildReviewContextFromDiff).mockResolvedValue({
      ...makeReviewContext(snapshot),
      diff: { ...snapshot.diff, raw: "diff --git a/src/app.ts b/src/app.ts\n+DIFF_LINE" },
      relatedFiles: [
        {
          path: "src/app.test.ts",
          reason: "test",
          content: "HUGE_RELATED".padEnd(1_100_000, "h"),
          truncated: false,
        },
      ],
    });

    await runReviewPipeline(skipInput(deps.executor), deps);

    const review = vi.mocked(deps.executor.execute).mock.calls[0]![0].review;
    expect(review.localContext).toContain("DIFF_LINE");
    expect(review.localContext).not.toContain("HUGE_RELATED");
    expect(review.localContext?.length).toBeLessThan(1_048_576);
    expect(deps.captureReviewOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        renderedContext: expect.objectContaining({
          degradations: [{ code: "related-file-truncated", count: 1 }],
        }),
      }),
    );
  });

  it("fails before calling the provider when the changed diff alone exceeds the limit", async () => {
    const snapshot = makeSnapshot([codeFile()]);
    const deps = makeDeps(snapshot);
    deps.renderReviewContextDocument = renderReviewContextDocument;
    vi.mocked(deps.buildReviewContextFromDiff).mockResolvedValue({
      ...makeReviewContext(snapshot),
      diff: {
        ...snapshot.diff,
        raw: `diff --git a/src/app.ts b/src/app.ts\n+${"d".repeat(1_100_000)}`,
      },
    });

    await expect(runReviewPipeline(skipInput(deps.executor), deps)).rejects.toThrow(
      ReviewInputTooLargeError,
    );
    await expect(runReviewPipeline(skipInput(deps.executor), deps)).rejects.toMatchObject({
      kind: "input-too-large",
      maxChars: 1_048_576,
      message: expect.stringMatching(/limit is 1,048,576.*smaller commits/),
    });
    expect(deps.executor.execute).not.toHaveBeenCalled();
    expect(deps.journal.finish).toHaveBeenCalledWith(
      expect.objectContaining({ terminalOutcome: "failed" }),
    );
  });
});
