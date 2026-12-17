import type { ReviewOptions } from "../review/types.js";
import type { ReasoningSelection } from "../review/reasoning.js";
import { releaseDirectory, runReview, type OpenCodeReviewResult } from "./client.js";
import { getServerHealth } from "./server.js";
import { releaseV2Directory, runV2Review } from "./v2-review.js";

export async function runOpenCodeReview(
  options: ReviewOptions,
  model: string,
  reasoning: ReasoningSelection,
): Promise<OpenCodeReviewResult> {
  const health = await getServerHealth(options.config.server.port, undefined, options.signal);
  if (!health?.healthy) throw new Error("Could not verify the OpenCode server.");
  return health.version?.startsWith("2.")
    ? runV2Review(options, model, reasoning, health)
    : runReview(options, model, reasoning);
}

export async function releaseOpenCodeDirectory(directory: string, port: number): Promise<void> {
  const health = await getServerHealth(port);
  if (!health?.healthy) throw new Error("Could not verify the OpenCode server.");
  return health.version?.startsWith("2.")
    ? releaseV2Directory(directory, port, health)
    : releaseDirectory(directory, port);
}
