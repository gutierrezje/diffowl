import { z } from "zod";
import { ReviewConfidenceSchema, ReviewContextDepthSchema, ReviewFocusSchema } from "../config.js";
import { ReviewBackendSchema } from "../review/backend-selection.js";
import { ReasoningVariantSchema } from "../review/reasoning.js";

export const EvalReportModeSchema = z.enum(["diffowl", "baseline", "both"]);

export const EvalManifestCaseSchema = z.object({
  id: z.string(),
  case_json_hash: z.string(),
  patch_hash: z.string(),
});

export const EvalRunManifestSchema = z.object({
  corpus_version: z.string(),
  cases: z.array(EvalManifestCaseSchema),
  // Results captured before the backend was selectable ran on OpenCode.
  backend: ReviewBackendSchema.default("opencode"),
  model: z.string(),
  reasoning: ReasoningVariantSchema.nullable(),
  depth: ReviewContextDepthSchema,
  min_confidence: ReviewConfidenceSchema,
  // Results captured before review focus existed ran without one.
  focus: z.array(ReviewFocusSchema).default([]),
  trials: z.number().int().positive(),
  mode: EvalReportModeSchema,
  diffowl_version: z.string(),
  node_version: z.string(),
  backend_version: z.string().nullable().default(null),
  // Read only. Older results recorded the OpenCode version under this name.
  opencode_version: z.string().nullable().optional(),
  started_at: z.string(),
  finished_at: z.string(),
});

export type EvalReportMode = z.output<typeof EvalReportModeSchema>;
export type EvalManifestCase = z.output<typeof EvalManifestCaseSchema>;
export type EvalRunManifest = z.output<typeof EvalRunManifestSchema>;

export interface EvalManifestVersions {
  diffowlVersion: string;
  nodeVersion: string;
  backendVersion: string | null;
}
