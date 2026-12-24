import type { DiffOwlConfig, ReviewContextDepth } from "../config.js";
import { isDocOnlyDiff, openStagedIndex, resolveCommitRef } from "../git/diff.js";
import type {
  AssignedReviewExecutor,
  ReviewExecutorOptions,
  ReviewProgressEvent,
  ReviewFinding,
  ReviewReport,
  ReviewTiming,
  ReviewUsage,
} from "./types.js";
import { createFailedReviewExecutionProvenance, createReviewInputIdentity } from "./provenance.js";
import {
  computeDiffHash,
  enrichReviewFindingsWithDurableMetadata,
  formatLifecycleSuppressedSummary,
  loadFindingOccurrenceCounts,
  mapReviewTarget,
  persistCanonicalReview,
  persistSkippedReview,
  updatePersistedReview,
  toFindingCandidate,
  type PersistCanonicalReviewInput,
  type PersistReviewRunResult,
  type UpdatePersistedReviewInput,
} from "../state/persist.js";
import {
  startReviewExecutionJournal,
  type ReviewExecutionJournal,
} from "../state/review-execution-journal.js";
import { filterFindingsByChangedFiles, filterFindingsByConfidence } from "./filters.js";
import {
  formatExcludedCandidateSummary,
  formatMarkdownCodeSpan,
  renderMarkdown,
  REPORT_SCHEMA_VERSION,
  writeMarkdownReport,
} from "./formatter.js";
import {
  buildReviewContextFromDiff,
  loadReviewSnapshot,
  renderReviewContextDocument,
  reviewFileFilter,
  type LoadedReviewSnapshot,
} from "./context.js";
import type { ReviewTarget } from "./target.js";
import {
  captureReviewOperation,
  createUnavailableContextReviewOperation,
  type UnavailableContextReviewOperation,
  type ReviewOperation,
} from "./operation.js";
import {
  ReviewCancelledError,
  ReviewExecutionFailureSchema,
  ReviewInputTooLargeError,
  ReviewTimeoutError,
  type ReviewExecutionFailure,
} from "./errors.js";
import { REVIEW_INPUT_LIMIT_CHARS, reviewPromptFrameChars } from "./prompt.js";
import { reasoningVariant } from "./reasoning.js";
import { createReviewExecutionTelemetry } from "./execution-telemetry.js";
import type { ReviewExecutionRecord } from "../state/types.js";
import {
  ALL_FILES_EXCLUDED,
  blockingContextDegradations,
  readReviewCheckout,
  reviewPolicySha256,
} from "./coverage.js";
import { openReviewCheckout, type ReviewCheckout } from "./checkout.js";
import { computeFindingFingerprint } from "../state/fingerprint.js";

const failureExecutionStore = new WeakMap<object, ReviewExecutionRecord>();

export function getReviewFailureExecution(cause: unknown): ReviewExecutionRecord | undefined {
  const failure = ReviewExecutionFailureSchema.safeParse(cause);
  return failure.success ? failureExecutionStore.get(failure.data.cause) : undefined;
}

export type ReviewPipelineOutcome =
  | {
      kind: "completed";
      report: ReviewReport;
      persisted: PersistReviewRunResult;
      reportPath: string;
      sessionId: string;
      suppressed: { outsideChangedFiles: ReviewFinding[]; belowConfidence: number };
      timings: ReviewTiming[];
      usage: ReviewUsage | null;
      effectiveModel: string | null;
      execution: PersistReviewRunResult["execution"];
    }
  | {
      kind: "skipped";
      reason: "empty-diff" | "documentation-only" | typeof ALL_FILES_EXCLUDED;
      summary: string;
      persisted: PersistReviewRunResult;
      reportPath: string | null;
      timings: ReviewTiming[];
    }
  | { kind: "empty-diff"; timings: ReviewTiming[] };

type ContinuedReview = {
  kind: "continue";
  snapshot: LoadedReviewSnapshot;
  timings: ReviewTiming[];
  operation: UnavailableContextReviewOperation;
};

export type ReviewSkipCheckOutcome = ReviewPipelineOutcome | ContinuedReview;

export interface ReviewPipelineInput {
  target: ReviewTarget;
  config: DiffOwlConfig;
  executor: AssignedReviewExecutor;
  depth: ReviewContextDepth;
  verbose: boolean;
  projectRoot: string;
  diffOwlDir: string;
  timings: ReviewTiming[];
  persistEmptyDiff: boolean;
  initialDiagnostics?: string[];
  signal?: AbortSignal;
  onProgress?: (event: ReviewProgressEvent) => void;
  onDiagnostics?: (diagnostics: string[]) => void;
  onStatus?: (message: string) => void;
  onWarning?: (message: string) => void;
}

export interface ReviewPipelineDeps {
  openStagedIndex: typeof openStagedIndex;
  openReviewCheckout: typeof openReviewCheckout;
  readReviewCheckout: typeof readReviewCheckout;
  loadReviewSnapshot: typeof loadReviewSnapshot;
  buildReviewContextFromDiff: typeof buildReviewContextFromDiff;
  renderReviewContextDocument: typeof renderReviewContextDocument;
  filterFindingsByConfidence: typeof filterFindingsByConfidence;
  filterFindingsByChangedFiles: typeof filterFindingsByChangedFiles;
  formatExcludedCandidateSummary: typeof formatExcludedCandidateSummary;
  computeDiffHash: typeof computeDiffHash;
  mapReviewTarget: typeof mapReviewTarget;
  persistCanonicalReview: typeof persistCanonicalReview;
  persistSkippedReview: typeof persistSkippedReview;
  updatePersistedReview: typeof updatePersistedReview;
  startReviewExecutionJournal: typeof startReviewExecutionJournal;
  captureReviewOperation: typeof captureReviewOperation;
  createUnavailableContextReviewOperation: typeof createUnavailableContextReviewOperation;
  resolveTargetCommit: typeof resolveTargetCommit;
  enrichReviewFindingsWithDurableMetadata: typeof enrichReviewFindingsWithDurableMetadata;
  formatLifecycleSuppressedSummary: typeof formatLifecycleSuppressedSummary;
  loadFindingOccurrenceCounts: typeof loadFindingOccurrenceCounts;
  renderMarkdown: typeof renderMarkdown;
  writeMarkdownReport: typeof writeMarkdownReport;
}

export const defaultReviewPipelineDeps: ReviewPipelineDeps = {
  openStagedIndex,
  openReviewCheckout,
  readReviewCheckout,
  buildReviewContextFromDiff,
  captureReviewOperation,
  createUnavailableContextReviewOperation,
  computeDiffHash,
  enrichReviewFindingsWithDurableMetadata,
  filterFindingsByChangedFiles,
  filterFindingsByConfidence,
  formatExcludedCandidateSummary,
  formatLifecycleSuppressedSummary,
  loadFindingOccurrenceCounts,
  loadReviewSnapshot,
  mapReviewTarget,
  startReviewExecutionJournal,
  persistCanonicalReview,
  persistSkippedReview,
  renderMarkdown,
  renderReviewContextDocument,
  resolveTargetCommit,
  updatePersistedReview,
  writeMarkdownReport,
};

export async function runReviewPipeline(
  input: ReviewPipelineInput,
  deps: ReviewPipelineDeps = defaultReviewPipelineDeps,
): Promise<ReviewPipelineOutcome> {
  const index =
    input.target.kind === "staged" ? await deps.openStagedIndex(input.projectRoot) : undefined;
  try {
    const outcome = await runReviewSkipChecks(input, deps, index?.path);
    if (outcome.kind !== "continue") {
      return outcome;
    }

    const checkoutStart = performance.now();
    const checkout = await deps.openReviewCheckout(
      input.projectRoot,
      outcome.snapshot.targetCommit,
      {
        signal: input.signal,
        onWarning: input.onWarning,
      },
    );
    recordReviewTiming(outcome.timings, "review-checkout", "Review checkout", checkoutStart);
    try {
      return await runReviewInCheckout(input, deps, outcome, checkout);
    } finally {
      await checkout.dispose();
    }
  } finally {
    await index?.dispose();
  }
}

async function runReviewInCheckout(
  input: ReviewPipelineInput,
  deps: ReviewPipelineDeps,
  { snapshot, timings, operation: pendingOperation }: ContinuedReview,
  { directory, disposable }: ReviewCheckout,
): Promise<ReviewPipelineOutcome> {
  const checkoutBefore =
    snapshot.targetCommit === null
      ? null
      : await deps.readReviewCheckout(directory, { disposable });
  const executionTelemetry = createReviewExecutionTelemetry();
  executionTelemetry.record({ type: "phase", phase: "context-build" });
  const { executor } = input;
  const executionJournal = await deps.startReviewExecutionJournal(input.diffOwlDir, {
    operation: pendingOperation,
    assignment: executor.assignment,
    telemetry: executionTelemetry,
    retention: input.config.retention,
  });
  let reviewContext: Awaited<ReturnType<typeof buildReviewContextFromDiff>>;
  let localContext: string;
  let operation: ReturnType<typeof captureReviewOperation>;
  try {
    const contextStart = performance.now();
    reviewContext = await deps.buildReviewContextFromDiff(snapshot, input.config, input.depth);
    recordReviewTiming(timings, "context-build", "Local review context build", contextStart);

    const contextRenderStart = performance.now();
    const frameChars = reviewPromptFrameChars(snapshot.target, input.config, {
      depth: input.depth,
      changedFiles: reviewContext.changedFiles.map((file) => file.file.path),
    });
    const renderedContext = deps.renderReviewContextDocument(reviewContext, {
      depth: input.depth,
      maxChars: REVIEW_INPUT_LIMIT_CHARS - frameChars,
    });
    localContext = renderedContext.text;
    recordReviewTiming(
      timings,
      "context-render",
      "Local review context render",
      contextRenderStart,
    );
    if (reviewContext.diagnostics.length > 0) {
      input.onDiagnostics?.(reviewContext.diagnostics);
    }
    operation = deps.captureReviewOperation({
      snapshot,
      context: reviewContext,
      renderedContext,
      id: pendingOperation.id,
      createdAt: pendingOperation.createdAt,
    });
    executionJournal.captureContext(operation);
    if (snapshot.diff.diagnostics?.length && reviewContext.changedFiles.length === 0) {
      throw new Error(
        "Git diff was truncated before any reviewable patch could be read. Review a smaller change.",
      );
    }
    // Only the diff and reference locations remain over budget; never truncate them. The check
    // follows context capture so the failed attempt records what was too large.
    const inputChars = frameChars + localContext.length;
    if (inputChars > REVIEW_INPUT_LIMIT_CHARS) {
      throw new ReviewInputTooLargeError(inputChars, REVIEW_INPUT_LIMIT_CHARS);
    }
  } catch (error) {
    finishFailedExecutionJournal(executionJournal, executor, null, input.onWarning);
    throw error;
  }
  executionJournal.record({ type: "phase", phase: "protocol-check" });

  const executorOptions: ReviewExecutorOptions = {
    snapshot,
    review: {
      target: snapshot.target,
      directory,
      disposableDirectory: disposable,
      sharedStateDirectory: input.diffOwlDir,
      config: input.config,
      localContext,
      changedFiles: reviewContext.changedFiles.map((file) => file.file.path),
      depth: input.depth,
    },
    onTelemetry: (event) => executionJournal.record(event),
  };
  if (input.signal) executorOptions.review.signal = input.signal;
  if (input.onProgress) executorOptions.review.onProgress = input.onProgress;
  if (input.onStatus) executorOptions.onStatus = input.onStatus;
  const emittedWarnings = new Set<string>();
  if (input.onWarning) {
    executorOptions.onWarning = (message) => {
      if (emittedWarnings.has(message)) return;
      emittedWarnings.add(message);
      input.onWarning?.(message);
    };
  }
  let execution: Awaited<ReturnType<AssignedReviewExecutor["execute"]>>;
  try {
    if (input.signal?.aborted) throw new ReviewCancelledError("Review cancelled by user.");
    execution = await executor.execute(executorOptions);
    if (input.signal?.aborted) throw new ReviewCancelledError("Review cancelled by user.");
  } catch (error) {
    const parsedFailure = ReviewExecutionFailureSchema.safeParse(error);
    finishFailedExecutionJournal(
      executionJournal,
      executor,
      parsedFailure.success ? parsedFailure.data : null,
      input.onWarning,
    );
    throw error;
  }
  timings.push(...execution.timings);
  const reviewResult = execution.review;
  const report: ReviewReport = reviewResult.report;

  for (const diagnostic of report.diagnostics ?? []) {
    if (emittedWarnings.has(diagnostic)) continue;
    emittedWarnings.add(diagnostic);
    input.onWarning?.(diagnostic);
  }

  const diagnostics = [...(input.initialDiagnostics ?? []), ...(report.diagnostics ?? [])];
  const confidenceFilter = deps.filterFindingsByConfidence(
    report.findings,
    input.config.min_confidence,
  );
  report.findings = confidenceFilter.findings;

  const changedFilesSet = new Set(reviewContext.changedFiles.map((file) => file.file.path));
  const changedFileFilter = deps.filterFindingsByChangedFiles(report.findings, changedFilesSet);
  report.findings = changedFileFilter.findings;
  // Kept out of findings and readiness, but shown so drift in untouched files is not lost.
  if (changedFileFilter.suppressed.length > 0) {
    report.outsideChangedFiles = changedFileFilter.suppressed;
  }
  if (confidenceFilter.dropped > 0 || changedFileFilter.suppressed.length > 0) {
    diagnostics.push(
      deps.formatExcludedCandidateSummary(
        confidenceFilter.dropped,
        changedFileFilter.suppressed.length,
      ),
    );
  }
  // A Git path can contain newlines and Markdown syntax.
  const quotePath = (path: string) => formatMarkdownCodeSpan(JSON.stringify(path));
  const unavailableFiles = reviewContext.changedFiles.flatMap(({ file, content }) =>
    content.status === "skipped" && content.uncovered
      ? [`${quotePath(file.path)} (${content.reason})`]
      : [],
  );
  if (unavailableFiles.length > 0) {
    const diagnostic = `Changed files this review could not cover: ${unavailableFiles.join(", ")}`;
    diagnostics.push(diagnostic);
    input.onWarning?.(diagnostic);
  }
  const binaryPaths = reviewContext.changedFiles
    .filter((file) => file.content.status === "binary")
    .map((file) => quotePath(file.file.path));
  if (binaryPaths.length > 0) {
    diagnostics.push(`Raw binary contents were not reviewed: ${binaryPaths.join(", ")}`);
  }
  if (diagnostics.length > 0) {
    report.diagnostics = diagnostics;
  }

  executionJournal.record({ type: "phase", phase: "persistence" });
  const persistStart = performance.now();
  const persistInput = {
    operation,
    ...(input.signal && { signal: input.signal }),
    source: {
      kind: "running-execution",
      executionId: executionJournal.executionId,
      execution: execution.runtimeProvenance,
      telemetry: executionJournal.snapshot(),
    },
    summary: report.summary,
    diagnostics,
    timings: [...timings, ...(report.timings ?? [])],
    findings: report.findings,
    symbolKeys: report.findings.map((finding) => findEnclosingSymbolKey(reviewContext, finding)),
  } satisfies PersistCanonicalReviewInput;
  let persisted: PersistReviewRunResult;
  try {
    persisted = await deps.persistCanonicalReview(input.diffOwlDir, persistInput);
  } catch (error) {
    const parsedFailure = ReviewExecutionFailureSchema.safeParse(error);
    finishFailedExecutionJournal(
      executionJournal,
      executor,
      parsedFailure.success ? parsedFailure.data : null,
      input.onWarning,
    );
    throw error;
  }
  recordReviewTiming(timings, "persist-state", "Persist review state", persistStart);
  let completedExecution: PersistReviewRunResult["execution"];
  try {
    completedExecution = executionJournal.finish(execution.runtimeProvenance);
  } finally {
    executionJournal.close();
  }
  persisted = { ...persisted, execution: completedExecution };

  report.findings = persisted.actionableFindings;
  const lifecycleSummary = deps.formatLifecycleSuppressedSummary(
    persisted.reconcile.suppressedCounts,
  );
  if (lifecycleSummary) {
    diagnostics.push(lifecycleSummary);
    report.diagnostics = diagnostics;
  }
  diagnostics.push(...persisted.identityDiagnostics);
  if (persisted.identityDiagnostics.length > 0) {
    report.diagnostics = diagnostics;
  }
  if (input.verbose && persisted.lifecycleSuppressedFindings.length > 0) {
    report.suppressedFindings = [
      ...(report.suppressedFindings ?? []),
      ...persisted.lifecycleSuppressedFindings,
    ];
  }

  report.findings = deps.enrichReviewFindingsWithDurableMetadata(
    report.findings,
    persisted.reconcile,
  );
  if (report.suppressedFindings) {
    report.suppressedFindings = deps.enrichReviewFindingsWithDurableMetadata(
      report.suppressedFindings,
      persisted.reconcile,
    );
  }

  const renderStart = performance.now();
  const markdown = deps.renderMarkdown(report);
  recordReviewTiming(timings, "render-report", "Markdown render", renderStart);

  const writeStart = performance.now();
  let reportPath: string;
  try {
    reportPath = await deps.writeMarkdownReport(
      input.diffOwlDir,
      markdown,
      buildReportMetadata({
        operation,
        reviewId: persisted.reviewId,
        sessionId: reviewResult.sessionId,
        projectRoot: input.projectRoot,
      }),
    );
    const publication: UpdatePersistedReviewInput = { reportPath, diagnostics };
    if (checkoutBefore !== null) {
      const checkoutAfter = await deps.readReviewCheckout(directory, { disposable });
      publication.coverage = {
        policySha256: reviewPolicySha256(input.config, input.depth),
        inputVerified:
          checkoutBefore.status === "" &&
          checkoutAfter.status === "" &&
          checkoutBefore.head === snapshot.targetCommit &&
          checkoutAfter.head === snapshot.targetCommit &&
          snapshot.source.kind === "git-commit" &&
          snapshot.source.sha === snapshot.targetCommit &&
          blockingContextDegradations(operation.contextManifest.degradationCounts).length === 0,
        untrackedActionableCount: persisted.actionableFindings.filter(
          (finding) =>
            finding.severity !== "info" &&
            computeFindingFingerprint(toFindingCandidate(finding)) === null,
        ).length,
      };
    }
    await deps.updatePersistedReview(input.diffOwlDir, persisted.reviewId, publication);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    diagnostics.push(`Report write failed: ${message}`);
    report.diagnostics = diagnostics;
    await deps.updatePersistedReview(input.diffOwlDir, persisted.reviewId, {
      reportPath: null,
      diagnostics,
    });
    throw err;
  }
  recordReviewTiming(timings, "write-report", "Report write", writeStart);

  return {
    kind: "completed",
    report,
    persisted,
    reportPath,
    sessionId: reviewResult.sessionId,
    suppressed: {
      outsideChangedFiles: changedFileFilter.suppressed,
      belowConfidence: confidenceFilter.dropped,
    },
    timings: [...timings, ...(report.timings ?? [])],
    usage: reviewResult.usage ?? null,
    effectiveModel: execution.effectiveModel ?? null,
    execution: persisted.execution,
  };
}

function finishFailedExecutionJournal(
  journal: ReviewExecutionJournal,
  executor: AssignedReviewExecutor,
  failure: ReviewExecutionFailure | null,
  onWarning: ReviewPipelineInput["onWarning"],
): void {
  const terminalOutcome = failure?.terminalOutcome ?? "failed";
  try {
    const execution = journal.finish(
      createFailedReviewExecutionProvenance(executor.assignment, terminalOutcome),
    );
    if (failure !== null) failureExecutionStore.set(failure.cause, execution);
    if (failure?.cause instanceof ReviewTimeoutError && execution.telemetry !== null) {
      failure.cause.message = formatReviewTimeoutMessage(
        failure.cause.message,
        execution.telemetry,
      );
    }
  } catch {
    onWarning?.("Review failed, and its terminal outcome could not be persisted.");
  } finally {
    journal.close();
  }
}

function formatReviewTimeoutMessage(
  message: string,
  telemetry: NonNullable<ReviewExecutionRecord["telemetry"]>,
): string {
  const phase = telemetry.terminal?.phase ?? telemetry.activePhase;
  const phaseText = phase === null ? "unknown" : phase.replaceAll("-", " ");
  const age = formatTelemetryDuration(telemetry.activity.ageMs);
  switch (telemetry.activity.status) {
    case "silent":
      return `${message} Active phase: ${phaseText}; no provider activity was observed for ${age}.`;
    case "active":
      return `${message} Active phase: ${phaseText}; last provider activity was ${age} ago.`;
    case "stalled":
      return `${message} Active phase: ${phaseText}; last provider activity was ${age} ago (stall interval ${formatTelemetryDuration(telemetry.stallIntervalMs)}).`;
    default: {
      const _exhaustive: never = telemetry.activity.status;
      return _exhaustive;
    }
  }
}

function formatTelemetryDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

export async function runReviewSkipChecks(
  input: ReviewPipelineInput,
  deps: ReviewPipelineDeps = defaultReviewPipelineDeps,
  indexFile?: string,
): Promise<ReviewSkipCheckOutcome> {
  const timings = [...input.timings];
  const shouldReviewFile = reviewFileFilter(input.config);
  const snapshot = await deps.loadReviewSnapshot(input.projectRoot, input.target, {
    includePath: shouldReviewFile,
    indexFile,
  });
  const { diff } = snapshot;
  const reviewInput = createReviewInputIdentity({
    targetKind: snapshot.target.kind,
    baseCommit: snapshot.baseCommit,
    mergeBaseCommit: snapshot.mergeBaseCommit,
    headCommit: snapshot.targetCommit,
    diffHash: deps.computeDiffHash(diff.raw),
  });
  const { targetRef } = deps.mapReviewTarget(snapshot.target);
  const operation = deps.createUnavailableContextReviewOperation({
    targetRef,
    reviewInput,
    depth: input.depth,
  });
  const skippedReview = {
    operation,
    ...(input.signal && { signal: input.signal }),
    model: input.executor.assignment.selection.requestedModel,
    reasoning: reasoningVariant(input.executor.assignment.reasoning) ?? null,
    depth: input.depth,
    sessionId: "",
    diagnostics: [...(input.initialDiagnostics ?? [])],
    timings,
    findings: [],
  };

  // A truncated prefix cannot establish that every changed file is out of scope.
  if (diff.diagnostics?.length) {
    return { kind: "continue", snapshot, timings, operation };
  }

  if (
    (snapshot.target.kind === "staged" || snapshot.target.kind === "base") &&
    diff.files.length === 0
  ) {
    if (!input.persistEmptyDiff) {
      return { kind: "empty-diff", timings };
    }
    const summary =
      snapshot.target.kind === "staged"
        ? "No staged changes to review."
        : "No committed branch changes to review.";
    return {
      kind: "skipped",
      reason: "empty-diff",
      summary,
      persisted: await deps.persistSkippedReview(input.diffOwlDir, {
        ...skippedReview,
        summary,
        skippedReason: "empty-diff",
      }),
      reportPath: null,
      timings,
    };
  }

  const allExcluded =
    diff.files.length > 0 && diff.files.every((file) => !shouldReviewFile(file.path));
  if (!allExcluded && !(input.config.skip_doc_only && isDocOnlyDiff(diff))) {
    return { kind: "continue", snapshot, timings, operation };
  }

  const reason = allExcluded ? ALL_FILES_EXCLUDED : "documentation-only";
  const summary = allExcluded
    ? "All changed files were excluded by the review policy. No code review performed."
    : "Documentation-only changes detected. No code review performed.";
  const persisted = await deps.persistSkippedReview(input.diffOwlDir, {
    ...skippedReview,
    summary,
    skippedReason: reason,
  });
  try {
    const reportPath = await deps.writeMarkdownReport(
      input.diffOwlDir,
      buildSkippedReviewMarkdown(diff, summary),
      buildReportMetadata({
        operation,
        reviewId: persisted.reviewId,
        sessionId: "",
        projectRoot: input.projectRoot,
      }),
    );
    const publication: UpdatePersistedReviewInput = { reportPath };
    // Filtering uses only the complete, commit-pinned diff. No reviewer checkout is involved.
    if (allExcluded && snapshot.source.kind === "git-commit") {
      publication.coverage = {
        policySha256: reviewPolicySha256(input.config, input.depth),
        inputVerified: snapshot.source.sha === snapshot.targetCommit,
        untrackedActionableCount: 0,
      };
    }
    await deps.updatePersistedReview(input.diffOwlDir, persisted.reviewId, publication);
    return { kind: "skipped", reason, summary, persisted, reportPath, timings };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await deps.updatePersistedReview(input.diffOwlDir, persisted.reviewId, {
      reportPath: null,
      diagnostics: [`Report write failed: ${message}`],
    });
    throw err;
  }
}

function buildReportMetadata(input: {
  operation: ReviewOperation;
  reviewId: string;
  sessionId: string;
  projectRoot: string;
}): NonNullable<Parameters<typeof writeMarkdownReport>[2]> {
  return {
    schema_version: REPORT_SCHEMA_VERSION,
    review_id: input.reviewId,
    session_id: input.sessionId,
    project_root: input.projectRoot,
    target: {
      kind: input.operation.input.targetKind,
      ref: input.operation.targetRef,
      base_commit: input.operation.input.baseCommit,
      merge_base_commit: input.operation.input.mergeBaseCommit,
      commit: input.operation.input.headCommit,
    },
  };
}

function buildSkippedReviewMarkdown(
  diff: {
    files: { path: string; additions: number; deletions: number }[];
  },
  summary: string,
): string {
  return [
    "### Summary",
    summary,
    "",
    "### Changed Files",
    ...diff.files.map((file) => `- ${file.path} (+${file.additions}/-${file.deletions})`),
  ].join("\n");
}

export async function resolveTargetCommit(
  target: ReviewTarget,
  resolveCommit: typeof resolveCommitRef = resolveCommitRef,
): Promise<string | null> {
  switch (target.kind) {
    case "staged":
      return null;
    case "last-commit":
    case "base":
      return resolveCommit("HEAD");
    case "commit":
      return resolveCommit(target.ref);
  }
}

function recordReviewTiming(
  timings: ReviewTiming[],
  phase: string,
  label: string,
  start: number,
): void {
  timings.push({ phase, label, ms: Math.max(0, Math.round(performance.now() - start)) });
}

function findEnclosingSymbolKey(
  context: Awaited<ReturnType<typeof buildReviewContextFromDiff>>,
  finding: ReviewReport["findings"][number],
): string | null {
  const fileContext = context.changedFiles.find((file) => file.file.path === finding.file);
  if (!fileContext || fileContext.astSymbols.length === 0) {
    return null;
  }

  const enclosing = fileContext.astSymbols
    .filter((symbol) => symbol.startLine <= finding.line && finding.line <= symbol.endLine)
    .sort((left, right) => {
      const leftSpan = left.endLine - left.startLine;
      const rightSpan = right.endLine - right.startLine;
      return (
        rightSpan - leftSpan ||
        left.startLine - right.startLine ||
        right.endLine - left.endLine ||
        left.kind.localeCompare(right.kind) ||
        left.name.localeCompare(right.name)
      );
    });
  const segments: string[] = [];
  for (const symbol of enclosing) {
    const segment = `${symbol.kind}:${symbol.name}`;
    segments.push(segment);
  }
  return segments.length > 0 ? `ts-v1|${segments.join("/")}` : null;
}
