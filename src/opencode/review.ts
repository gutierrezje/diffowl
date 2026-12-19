import type { ReviewOptions } from "../review/types.js";
import type { ReasoningSelection } from "../review/reasoning.js";
import { releaseDirectory, runReview, type OpenCodeReviewResult } from "./client.js";
import { getRunningServer, type ServerHealth } from "./server.js";
import { releaseV2Directory, runV2Review } from "./v2-review.js";

export async function runOpenCodeReview(
  options: ReviewOptions,
  model: string,
  reasoning: ReasoningSelection,
  health: ServerHealth,
  timeout: AbortSignal,
  onWarning?: (message: string) => void,
): Promise<OpenCodeReviewResult> {
  if (health.version?.startsWith("2."))
    return runV2Review(options, model, reasoning, health, timeout, onWarning);

  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  await recheckLegacyServer(options.config.server.port, health, signal);
  return runReview(options, model, reasoning, timeout);
}

export async function releaseOpenCodeDirectory(
  directory: string,
  port: number,
  health: ServerHealth,
): Promise<void> {
  if (health.version?.startsWith("2.")) return releaseV2Directory(directory, port, health);

  await recheckLegacyServer(port, health);
  return releaseDirectory(directory, port);
}

// V1 has no verified transport. Recheck the service before sending a checkout path.
async function recheckLegacyServer(port: number, prepared: ServerHealth, signal?: AbortSignal) {
  const current = await getRunningServer(port, undefined, signal);
  if (!current || current.version !== prepared.version) {
    throw new Error(`OpenCode server on port ${port} changed or became unavailable.`);
  }
}
