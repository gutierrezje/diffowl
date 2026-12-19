import type { ReviewOptions } from "../review/types.js";
import type { ReasoningSelection } from "../review/reasoning.js";
import { releaseDirectory, runReview, type OpenCodeReviewResult } from "./client.js";
import { getServerHealth, serverAccessMessage } from "./server.js";
import { releaseV2Directory, runV2Review } from "./v2-review.js";

export async function runOpenCodeReview(
  options: ReviewOptions,
  model: string,
  reasoning: ReasoningSelection,
  timeout = AbortSignal.timeout(options.config.timeout * 1000),
  onWarning?: (message: string) => void,
): Promise<OpenCodeReviewResult> {
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const health = await getServerHealth(options.config.server.port, undefined, signal);
  if (health?.authenticationRequired)
    throw new Error(serverAccessMessage(options.config.server.port));
  if (!health?.healthy) throw new Error("Could not verify the OpenCode server.");
  return health.version?.startsWith("2.")
    ? runV2Review(options, model, reasoning, health, timeout, onWarning)
    : runReview(options, model, reasoning, timeout);
}

export async function releaseOpenCodeDirectory(directory: string, port: number): Promise<void> {
  const health = await getServerHealth(port);
  if (health?.authenticationRequired) throw new Error(serverAccessMessage(port));
  if (!health?.healthy) throw new Error("Could not verify the OpenCode server.");
  return health.version?.startsWith("2.")
    ? releaseV2Directory(directory, port, health)
    : releaseDirectory(directory, port);
}
