import type { DiffOwlConfig } from "../config.js";
import { parseBackendModel } from "../review/backend-selection.js";
import { ReviewCancelledError } from "../review/errors.js";
import type { ReviewAssignment } from "../review/provenance.js";
import type { ReviewExecutor, ReviewTiming } from "../review/types.js";
import { releaseDirectory, runReview } from "./client.js";
import { ensureServer, isServerRunning } from "./server.js";

interface OpenCodeExecutorDependencies {
  ensureServer: typeof ensureServer;
  isServerRunning: typeof isServerRunning;
  runReview: typeof runReview;
  releaseDirectory: typeof releaseDirectory;
}

const defaultDependencies: OpenCodeExecutorDependencies = {
  ensureServer,
  isServerRunning,
  runReview,
  releaseDirectory,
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
      if (options.review.signal?.aborted)
        throw new ReviewCancelledError("Review cancelled by user.");
      const serverStart = performance.now();
      options.onStatus?.("Connecting to OpenCode...");
      await prepareReviewServer(options.review.config, dependencies);
      const serverTiming = createTiming("server-ensure", "OpenCode server ensure", serverStart);

      const reviewStart = performance.now();
      options.onStatus?.("Reviewing changes...");
      try {
        const { effectiveModel, ...review } = await dependencies.runReview(
          options.review,
          model,
          assignment.reasoning,
        );
        const reviewTiming = createTiming("review-run", "OpenCode review run", reviewStart);

        const result: Awaited<ReturnType<ReviewExecutor["execute"]>> = {
          review,
          timings: [serverTiming, reviewTiming],
        };
        if (effectiveModel !== undefined) result.effectiveModel = effectiveModel;
        return result;
      } finally {
        if (options.review.disposableDirectory) {
          // Every other review shares the project directory. A review checkout is a new directory
          // each time, so the long-running server would otherwise keep one instance per review.
          try {
            await dependencies.releaseDirectory(
              options.review.directory,
              options.review.config.server.port,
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
  dependencies: Pick<OpenCodeExecutorDependencies, "ensureServer" | "isServerRunning">,
): Promise<void> {
  if (config.server.auto_start) {
    await dependencies.ensureServer(config.server.port);
    return;
  }

  if (await dependencies.isServerRunning(config.server.port)) {
    return;
  }

  throw new Error(
    `OpenCode server is not running on port ${config.server.port}. Start it with \`diffowl server start\` or set server.auto_start: true.`,
  );
}

function createTiming(phase: string, label: string, start: number): ReviewTiming {
  return { phase, label, ms: Math.max(0, Math.round(performance.now() - start)) };
}
