import type { readReadinessEvidence } from "../state/readiness-evidence.js";
import type { ReviewExecutionPhase } from "./execution-telemetry.js";
import type { ReviewExecutionTerminalOutcome } from "./provenance.js";

type ReadinessExecution = ReturnType<typeof readReadinessEvidence>["executions"][number];

interface ExecutionDetails {
  source: "execution";
  execution_id: string | null;
  target: {
    kind: ReadinessExecution["input"]["targetKind"];
    base_commit: string | null;
    merge_base_commit: string | null;
    head_commit: string;
  };
  timestamp: string | null;
  last_phase: ReviewExecutionPhase | null;
  exit_code: null;
}

interface FailedHook {
  source: "hook-queue";
  kind: "failed-hook";
  execution_id: null;
  target: { kind: "hook"; base_commit: null; merge_base_commit: null; head_commit: string };
  terminal_outcome: null;
  timestamp: string | null;
  last_phase: null;
  exit_code: number;
}

type ExecutionFailure =
  | {
      kind: "failed-execution";
      terminal_outcome: Exclude<ReviewExecutionTerminalOutcome, "completed">;
    }
  | { kind: "abandoned-runner"; terminal_outcome: "running" }
  | { kind: "missing-publication"; terminal_outcome: "completed" };

export type ReadinessFailure = FailedHook | (ExecutionDetails & ExecutionFailure);

/** Called only for a dead owner, an unsuccessful execution, or a completion without a publication. */
export function executionFailure(execution: ReadinessExecution, commit: string): ReadinessFailure {
  const details: ExecutionDetails = {
    source: "execution",
    execution_id: boundedExecutionId(execution.id),
    target: {
      kind: execution.input.targetKind,
      base_commit: boundedCommitId(execution.input.baseCommit),
      merge_base_commit: boundedCommitId(execution.input.mergeBaseCommit),
      head_commit: commit,
    },
    timestamp: normalizeFailureTimestamp(execution.updatedAt),
    last_phase: execution.telemetry?.terminal?.phase ?? execution.telemetry?.activePhase ?? null,
    exit_code: null,
  };
  const outcome = execution.outcome;
  if (outcome === "running")
    return { ...details, kind: "abandoned-runner", terminal_outcome: outcome };
  if (outcome === "completed")
    return { ...details, kind: "missing-publication", terminal_outcome: outcome };
  return { ...details, kind: "failed-execution", terminal_outcome: outcome };
}

export function failureForHook(
  commit: string,
  timestamp: string,
  exitCode: number,
): ReadinessFailure {
  return {
    source: "hook-queue",
    kind: "failed-hook",
    execution_id: null,
    target: {
      kind: "hook",
      base_commit: null,
      merge_base_commit: null,
      head_commit: commit,
    },
    terminal_outcome: null,
    timestamp: normalizeFailureTimestamp(timestamp),
    last_phase: null,
    exit_code: exitCode,
  };
}

export function chooseReadinessFailure(
  current: ReadinessFailure | null,
  candidate: ReadinessFailure,
): ReadinessFailure {
  if (current === null) return candidate;
  if (
    current.target.head_commit === candidate.target.head_commit &&
    current.source !== candidate.source
  )
    return current.source === "execution" ? current : candidate;
  const currentTimestamp = current.timestamp ?? "";
  const candidateTimestamp = candidate.timestamp ?? "";
  if (candidateTimestamp !== currentTimestamp) {
    return candidateTimestamp > currentTimestamp ? candidate : current;
  }
  if (current.source !== candidate.source)
    return current.source === "execution" ? current : candidate;
  return candidate.target.head_commit < current.target.head_commit ? candidate : current;
}

function normalizeFailureTimestamp(value: string | null): string | null {
  if (value === null) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
}

function boundedExecutionId(value: string): string | null {
  return /^exe_[a-zA-Z0-9_-]{1,124}$/.test(value) ? value : null;
}

function boundedCommitId(value: string | null): string | null {
  return value !== null && /^[0-9a-f]{40,64}$/.test(value) ? value : null;
}

export function describeReadinessFailure(failure: ReadinessFailure): string {
  const time = failure.timestamp ?? "unknown time";
  const phase = failure.last_phase ?? "unknown phase";
  const executionId = failure.execution_id ?? "unknown execution";
  const base =
    failure.target.kind === "base" && failure.target.base_commit !== null
      ? ` from base ${failure.target.base_commit} (merge base ${failure.target.merge_base_commit ?? "unknown"})`
      : "";
  const target =
    failure.target.kind === "base"
      ? `branch ${failure.target.head_commit}${base}`
      : `commit ${failure.target.head_commit}`;
  switch (failure.kind) {
    case "failed-execution":
      return `Review execution ${executionId} for ${target} ${failure.terminal_outcome.replace("-", " ")} at ${time} during ${phase}.`;
    case "abandoned-runner":
      return `Review execution ${executionId} for ${target} was last reported running at ${time} during ${phase}. No live owner or terminal result is recorded.`;
    case "missing-publication":
      return `Review execution ${executionId} for ${target} completed at ${time} during ${phase}. No published review is recorded.`;
    case "failed-hook":
      return `Hook queue item for commit ${failure.target.head_commit} failed at ${time} with exit code ${failure.exit_code}. No execution ID or phase is available.`;
  }
}
