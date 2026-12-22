import { z } from "zod";
import { ReviewConfidenceSchema, type DiffOwlConfig, type ReviewContextDepth } from "../config.js";
import type { LoadedReviewSnapshot } from "./context.js";
import type { ReviewAgentInstructions } from "./prompt.js";
import type { ReviewTarget } from "./target.js";
import type { ReviewUsage } from "./usage.js";
import type {
  CompletedReviewExecutionProvenance,
  ReviewAssignment,
  ReviewExecutionRuntimeProvenance,
} from "./provenance.js";
import type { ReviewExecutionTelemetryEvent } from "./execution-telemetry.js";

export const ReviewSeveritySchema = z.enum(["error", "warning", "info"]);

export type ReviewSeverity = z.output<typeof ReviewSeveritySchema>;

export type { ReviewConfidence } from "../config.js";
export type { ReviewUsage, ReviewUsageTokens } from "./usage.js";

export const DurableFindingMetadataSchema = z.object({
  id: z.string(),
  classification: z.enum(["new", "existing", "regressed"]),
  status: z.enum(["open", "deferred", "dismissed", "fixed", "regressed"]),
  lifecycleSuppressed: z.boolean().optional(),
});

export const ReviewFindingSchema = z.object({
  severity: ReviewSeveritySchema,
  file: z.string(),
  line: z.number(),
  evidence: z.string().optional(),
  title: z.string(),
  body: z.string(),
  confidence: ReviewConfidenceSchema,
  durable: DurableFindingMetadataSchema.optional(),
});

export const ReviewTimingSchema = z.object({
  phase: z.string(),
  label: z.string(),
  ms: z.number(),
});

export type DurableFindingMetadata = z.output<typeof DurableFindingMetadataSchema>;
export type ReviewFinding = z.output<typeof ReviewFindingSchema>;
export type ReviewTiming = z.output<typeof ReviewTimingSchema>;

export interface ReviewReport {
  summary: string;
  findings: ReviewFinding[];
  suppressedFindings?: ReviewFinding[];
  /** Informational candidates in files the diff did not touch; never findings, never blocking. */
  outsideChangedFiles?: ReviewFinding[];
  diagnostics?: string[];
  timings?: ReviewTiming[];
}

export interface ReviewOptions {
  target: ReviewTarget;
  directory: string;
  /**
   * True when `directory` exists only for this review and is removed afterwards. A backend
   * that keeps state per directory must release it before `execute` settles.
   */
  disposableDirectory?: boolean;
  /** Review state can live in another checkout when the project uses worktrees. */
  sharedStateDirectory?: string;
  config: DiffOwlConfig;
  localContext?: string;
  /** Reviewed changed paths; path-scoped rules are sent only when one matches. */
  changedFiles?: string[];
  depth: ReviewContextDepth;
  /** Replaces DiffOwl's instructions. The backend still attaches its own output contract. */
  agentInstructions?: ReviewAgentInstructions;
  userPrompt?: string;
  onProgress?: (event: ReviewProgressEvent) => void;
  signal?: AbortSignal;
}

export interface ReviewResult {
  report: ReviewReport;
  sessionId: string;
  usage?: ReviewUsage;
}

export interface ReviewExecutorOptions {
  review: ReviewOptions;
  /** Pinned source for backends that read Git objects instead of the checkout. */
  snapshot?: Pick<LoadedReviewSnapshot, "root" | "source" | "stagedDiffId">;
  onStatus?: (message: string) => void;
  onWarning?: (message: string) => void;
  onTelemetry?: (event: ReviewExecutionTelemetryEvent) => void;
}

export interface ReviewExecutionResult {
  review: ReviewResult;
  timings: ReviewTiming[];
  /** Backend-reported effective model. Omitted when the adapter cannot observe it. */
  effectiveModel?: string;
  runtimeProvenance?: ReviewExecutionRuntimeProvenance;
}

export interface ReviewExecutor {
  execute(options: ReviewExecutorOptions): Promise<ReviewExecutionResult>;
}

export interface AssignedReviewExecutor {
  readonly assignment: ReviewAssignment;
  execute(
    options: ReviewExecutorOptions,
  ): Promise<ReviewExecutionResult & { runtimeProvenance: CompletedReviewExecutionProvenance }>;
}

export type ReviewProgressEvent =
  | { type: "server"; message: string }
  | { type: "session"; message: string; sessionId: string }
  | { type: "tool"; message: string; tool: string; status: string }
  | { type: "output"; message: string; characters: number }
  | { type: "timing"; message: string; phase: string; ms: number }
  | { type: "idle"; message: string };
