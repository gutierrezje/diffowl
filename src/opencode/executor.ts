import type { DiffOwlConfig } from "../config.js";
import { parseBackendModel } from "../review/backend-selection.js";
import { ReviewCancelledError, ReviewTimeoutError } from "../review/errors.js";
import type { ReviewAssignment } from "../review/provenance.js";
import type { ReviewExecutor, ReviewTiming } from "../review/types.js";
import { releaseOpenCodeDirectory, runOpenCodeReview } from "./review.js";
import { ensureServer, getRunningServer, type ServerHealth } from "./server.js";

interface OpenCodeExecutorDependencies {
  ensureServer: typeof ensureServer;
  getRunningServer: typeof getRunningServer;
  runReview: typeof runOpenCodeReview;
  releaseDirectory: typeof releaseOpenCodeDirectory;
}

const defaultDependencies: OpenCodeExecutorDependencies = {
  ensureServer,
  getRunningServer,
  runReview: runOpenCodeReview,
  releaseDirectory: releaseOpenCodeDirectory,
};

export function createOpenCodeReviewExecutor(
  assignment: ReviewAssignment,
  dependencies: OpenCodeExecutorDependencies = defaultDependencies,
): ReviewExecutor {
  if (assignment.selection.backend !== "opencode") {
    throw new Error("OpenCode executor requires an OpenCode assignment.");
  }
  const model = parseBackendModel("opencode", assignment.selection.requestedModel);
  return {
    execute: async (options) => {
      const timeout = AbortSignal.timeout(options.review.config.timeout * 1000);
      const signal = options.review.signal
        ? AbortSignal.any([options.review.signal, timeout])
        : timeout;
      const serverStart = performance.now();
      let reviewServer: ServerHealth | undefined;
      const unreportedWarnings: string[] = [];
      const onWarning =
        options.onWarning ?? ((message: string) => unreportedWarnings.push(message));
      options.onStatus?.("Connecting to OpenCode...");
      try {
        signal.throwIfAborted();
        const server = await prepareReviewServer(options.review.config, dependencies, signal);
        signal.throwIfAborted();
        const serverTiming = createTiming("server-ensure", "OpenCode server ensure", serverStart);
        const reviewStart = performance.now();
        options.onStatus?.("Reviewing changes...");
        reviewServer = server;
        const { effectiveModel, ...review } = await dependencies.runReview(
          options.review,
          model,
          assignment.reasoning,
          server,
          timeout,
          onWarning,
        );
        const reviewTiming = createTiming("review-run", "OpenCode review run", reviewStart);

        const result: Awaited<ReturnType<ReviewExecutor["execute"]>> = {
          review,
          timings: [serverTiming, reviewTiming],
        };
        if (effectiveModel !== undefined) result.effectiveModel = effectiveModel;
        return result;
      } catch (error) {
        const warning = unreportedWarnings.length ? ` ${unreportedWarnings.join(" ")}` : "";
        if (options.review.signal?.aborted)
          throw new ReviewCancelledError(`Review cancelled by user.${warning}`, { cause: error });
        if (timeout.aborted)
          throw new ReviewTimeoutError(`OpenCode review timed out.${warning}`, { cause: error });
        if (warning) {
          if (error instanceof Error) error.message += warning;
          else throw new Error(`OpenCode review failed.${warning}`, { cause: error });
        }
        throw error;
      } finally {
        if (reviewServer && options.review.disposableDirectory) {
          // Every other review shares the project directory. A review checkout is a new directory
          // each time, so the long-running server would otherwise keep one instance per review.
          try {
            await dependencies.releaseDirectory(
              options.review.directory,
              options.review.config.server.port,
              reviewServer,
            );
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            options.onWarning?.(
              `OpenCode kept its state for the review checkout until the server restarts: ${reason}`,
            );
          }
        }
      }
    },
  };
}

async function prepareReviewServer(
  config: DiffOwlConfig,
  dependencies: Pick<OpenCodeExecutorDependencies, "ensureServer" | "getRunningServer">,
  signal: AbortSignal,
): Promise<ServerHealth> {
  if (config.server.auto_start)
    return dependencies.ensureServer(config.server.port, undefined, signal);

  const server = await dependencies.getRunningServer(config.server.port, undefined, signal);
  if (server) return server;

  throw new Error(
    `OpenCode server is not running on port ${config.server.port}. Start it with \`diffowl server start\` or set server.auto_start: true.`,
  );
}

function createTiming(phase: string, label: string, start: number): ReviewTiming {
  return { phase, label, ms: Math.max(0, Math.round(performance.now() - start)) };
}
