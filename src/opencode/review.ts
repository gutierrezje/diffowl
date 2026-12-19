import type { ReviewOptions } from "../review/types.js";
import type { ReasoningSelection } from "../review/reasoning.js";
import { releaseDirectory, runReview, type OpenCodeReviewResult } from "./client.js";
import type { ServerHealth } from "./server.js";
import { releaseV2Directory, runV2Review } from "./v2-review.js";

export async function runOpenCodeReview(
  options: ReviewOptions,
  model: string,
  reasoning: ReasoningSelection,
  health: ServerHealth,
  timeout: AbortSignal,
  onWarning?: (message: string) => void,
): Promise<OpenCodeReviewResult> {
  return health.version?.startsWith("2.")
    ? runV2Review(options, model, reasoning, health, timeout, onWarning)
    : runReview(options, model, reasoning, timeout);
}

export async function releaseOpenCodeDirectory(
  directory: string,
  port: number,
  health: ServerHealth,
): Promise<void> {
  return health.version?.startsWith("2.")
    ? releaseV2Directory(directory, port, health)
    : releaseDirectory(directory, port);
}
