import type { DiffOwlConfig } from "../config.js";
import type { ReviewExecutorOptions, ReviewOptions } from "../review/types.js";
import type { ReasoningSelection } from "../review/reasoning.js";
import { releaseDirectory, runReview, type OpenCodeReviewResult } from "./client.js";
import { enforcesSessionPermissions, OPENCODE_TOO_OLD } from "./inspection.js";
import { ensureServer, getRunningServer, type RunningServer } from "./server.js";
import { releaseV2Directory, runV2Review } from "./v2-review.js";

export async function prepareReviewServer(
  config: DiffOwlConfig,
  signal: AbortSignal,
): Promise<RunningServer> {
  const { port, auto_start: autoStart } = config.server;
  const health = autoStart
    ? await ensureServer(port, undefined, signal)
    : await getRunningServer(port, undefined, signal);
  if (!health) {
    throw new Error(
      `OpenCode server is not running on port ${port}. Start it with \`diffowl server start\` or set server.auto_start: true.`,
    );
  }
  return health;
}

export async function runOpenCodeReview(
  options: ReviewOptions,
  model: string,
  reasoning: ReasoningSelection,
  server: RunningServer,
  timeout: AbortSignal,
  onWarning?: (message: string) => void,
  onTelemetry?: ReviewExecutorOptions["onTelemetry"],
): Promise<OpenCodeReviewResult> {
  if (server.protocol === "v2")
    return runV2Review(options, model, reasoning, server, timeout, onWarning, onTelemetry);
  if (!enforcesSessionPermissions(server.version)) {
    throw new Error(
      `The running OpenCode server is ${server.version ?? "an unknown version"}. ${OPENCODE_TOO_OLD} If you already upgraded, run \`diffowl server stop && diffowl server start\`.`,
    );
  }
  return runReview(options, model, reasoning, timeout, server.transport);
}

export async function releaseOpenCodeDirectory(
  directory: string,
  port: number,
  server: RunningServer,
): Promise<void> {
  return server.protocol === "v2"
    ? releaseV2Directory(directory, port, server)
    : releaseDirectory(directory, port, server.transport);
}
