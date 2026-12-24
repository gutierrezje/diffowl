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
    expect(deps.writeMarkdownReport).not.toHaveBeenCalled();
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
    expect(deps.writeMarkdownReport).not.toHaveBeenCalled();
  });

  it("persists empty-diff skipped outcomes when requested", async () => {
    const deps = makeDeps(makeSnapshot([]));

    const outcome = await runReviewSkipChecks(
      skipInput(deps.executor, { persistEmptyDiff: true }),
      deps,
    );

    expect(outcome).toMatchObject({ kind: "skipped", reason: "empty-diff", reportPath: null });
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
    expect(deps.writeMarkdownReport).not.toHaveBeenCalled();
  });

  it("persists empty branch diffs with their captured target identity", async () => {
    const target = { kind: "base", ref: "main" } as const;
    const deps = makeDeps(makeSnapshot([], target));
    vi.mocked(deps.mapReviewTarget).mockReturnValue({ targetRef: "main" });

    const outcome = await runReviewSkipChecks(
      { ...skipInput(deps.executor, { persistEmptyDiff: true }), target },
      deps,
    );

    expect(outcome).toMatchObject({ kind: "skipped", reason: "empty-diff", reportPath: null });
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

  it("writes a documentation-only skipped report and records its path", async () => {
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
      reportPath: "/repo/.diffowl/reviews/review.md",
    });
    expect(deps.writeMarkdownReport).toHaveBeenCalledWith(
      "/repo/.diffowl",
      `### Summary
Documentation-only changes detected. No code review performed.

### Changed Files
- README.md (+4/-1)
- docs/usage.md (+12/-0)`,
      expect.anything(),
    );
    expect(outcome.kind === "skipped" ? outcome.timings : null).not.toBe(inputTimings);
    expect(inputTimings).toEqual([{ phase: "preflight", label: "Preflight", ms: 1 }]);
    expect(deps.updatePersistedReview).toHaveBeenCalledWith("/repo/.diffowl", "rev_1", {
      reportPath: "/repo/.diffowl/reviews/review.md",
    });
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
    expect(deps.writeMarkdownReport).toHaveBeenCalledWith("/repo/.diffowl", expect.any(String), {
      schema_version: 2,
      review_id: "rev_1",
      session_id: "",
      project_root: "/repo",
      target: {
        kind: "commit",
        ref: "HEAD~1",
        base_commit: "first-parent",
        merge_base_commit: null,
        commit: "abc123",
      },
    });
  });

  it("records diagnostics and rethrows documentation-only report write failures", async () => {
    const deps = makeDeps(makeSnapshot([docFile()]));
    vi.mocked(deps.writeMarkdownReport).mockRejectedValue(new Error("disk full"));

    await expect(runReviewSkipChecks(skipInput(deps.executor), deps)).rejects.toThrow("disk full");
    expect(deps.updatePersistedReview).toHaveBeenCalledWith("/repo/.diffowl", "rev_1", {
      reportPath: null,
      diagnostics: ["Report write failed: disk full"],
    });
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
      reportPath: "/repo/.diffowl/reviews/review.md",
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
      }),
    );
    expect(deps.updatePersistedReview).toHaveBeenCalledWith("/repo/.diffowl", "rev_1", {
      reportPath: "/repo/.diffowl/reviews/review.md",
      diagnostics: ["excluded summary"],
      coverage: {
        inputVerified: true,
        policySha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        untrackedActionableCount: 1,
      },
    });
  });

  it("lists candidates outside the changed files in the report without making them findings", async () => {
    const deps = makeDeps(makeSnapshot([codeFile()]));
    deps.filterFindingsByChangedFiles = defaultReviewPipelineDeps.filterFindingsByChangedFiles;
    deps.renderMarkdown = defaultReviewPipelineDeps.renderMarkdown;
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
    const markdown = vi.mocked(deps.writeMarkdownReport).mock.calls[0]?.[1] ?? "";
    const outsideSection = markdown.slice(markdown.indexOf("### Outside Changed Files"));
    expect(outsideSection).toContain("**[WARNING] src/integrations/agent-path.ts:42**");
    expect(outsideSection).toContain(stale.title);
    expect(outsideSection).toContain(stale.body);
    expect(markdown).not.toContain("### Suppressed Findings");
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

  it("writes the exact commit comparison into report metadata", async () => {
    const snapshot = {
      ...makeSnapshot([codeFile()], { kind: "commit", ref: "merge-head" }),
      baseCommit: "first-parent",
      targetCommit: "merge-head",
    };
    const deps = makeDeps(snapshot);

    await runReviewPipeline(skipInput(deps.executor), deps);

    expect(deps.writeMarkdownReport).toHaveBeenCalledWith("/repo/.diffowl", "markdown", {
      schema_version: 2,
      review_id: "rev_1",
      session_id: "session",
      project_root: "/repo",
      target: {
        kind: "commit",
        ref: "merge-head",
        base_commit: "first-parent",
        merge_base_commit: null,
        commit: "merge-head",
      },
    });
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
      "render-report",
      "write-report",
      "model",
    ]);
    expect(deps.persistCanonicalReview).toHaveBeenCalledWith(
      "/repo/.diffowl",
      expect.objectContaining({
        timings: expect.arrayContaining([{ phase: "executor", label: "Review runtime", ms: 11 }]),
      }),
    );
  });

  it("records diagnostics and rethrows completed-path report write failures", async () => {
    const deps = makeDeps(makeSnapshot([codeFile()]));
    vi.mocked(deps.writeMarkdownReport).mockRejectedValue(new Error("disk full"));

    await expect(runReviewPipeline(skipInput(deps.executor), deps)).rejects.toThrow("disk full");
    expect(deps.updatePersistedReview).toHaveBeenCalledWith("/repo/.diffowl", "rev_1", {
      reportPath: null,
      diagnostics: ["Report write failed: disk full"],
    });
  });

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
