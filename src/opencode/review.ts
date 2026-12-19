import type { DiffOwlConfig } from "../config.js";
import type { VerifiedTransport } from "./connection.js";
import type { ReviewOptions } from "../review/types.js";
import type { ReasoningSelection } from "../review/reasoning.js";
import { releaseDirectory, runReview, type OpenCodeReviewResult } from "./client.js";
import {
  pinnedServerDependencies,
  ensureServer,
  getRunningServer,
  type ServerHealth,
} from "./server.js";
import { releaseV2Directory, runV2Review } from "./v2-review.js";

export type ReviewServer =
  | { protocol: "v1"; transport: VerifiedTransport }
  | { protocol: "v2"; health: ServerHealth };

export async function prepareReviewServer(
  config: DiffOwlConfig,
  signal: AbortSignal,
): Promise<ReviewServer> {
  const { port, auto_start: autoStart } = config.server;
  const health = autoStart
    ? await ensureServer(port, pinnedServerDependencies, signal)
    : await getRunningServer(port, pinnedServerDependencies, signal);
  if (!health) {
    throw new Error(
      `OpenCode server is not running on port ${port}. Start it with \`diffowl server start\` or set server.auto_start: true.`,
    );
  }
  if (health.version?.startsWith("2.")) return { protocol: "v2", health };
  if (!health.verifiedV1)
    throw new Error(`Could not verify the OpenCode listener on port ${port}.`);
  return { protocol: "v1", transport: health.verifiedV1 };
}

export async function runOpenCodeReview(
  options: ReviewOptions,
  model: string,
  reasoning: ReasoningSelection,
  server: ReviewServer,
  timeout: AbortSignal,
  onWarning?: (message: string) => void,
): Promise<OpenCodeReviewResult> {
  return server.protocol === "v2"
    ? runV2Review(options, model, reasoning, server.health, timeout, onWarning)
    : runReview(options, model, reasoning, timeout, server.transport);
}

export async function releaseOpenCodeDirectory(
  directory: string,
  port: number,
  server: ReviewServer,
): Promise<void> {
  return server.protocol === "v2"
    ? releaseV2Directory(directory, port, server.health)
    : releaseDirectory(directory, port, server.transport);
}
