import type { DiffOwlConfig } from "../config.js";
import type { ReviewOptions } from "../review/types.js";
import type { ReasoningSelection } from "../review/reasoning.js";
import { releaseDirectory, runReview, type OpenCodeReviewResult } from "./client.js";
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
): Promise<OpenCodeReviewResult> {
  if (server.protocol === "v2")
    return runV2Review(options, model, reasoning, server, timeout, onWarning);
  assertEnforcesSessionPermissions(server.version);
  return runReview(options, model, reasoning, timeout, server.transport);
}

/** Before 1.3.0, OpenCode stored a session's permissions but still ran plugin tools they deny. */
function assertEnforcesSessionPermissions(version: string | undefined): void {
  const minor = /^1\.(\d+)\./.exec(version ?? "")?.[1];
  if (minor !== undefined && Number(minor) >= 3) return;
  throw new Error(
    `Reviews need OpenCode 1.3.0 or later to keep the reviewer read-only. The running server is ${version ?? "an unknown version"}. Upgrade OpenCode, then run \`diffowl server stop && diffowl server start\`.`,
  );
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
