import { OPENCODE_1_DEPRECATED } from "./inspection.js";
import type { RunningServer } from "./server.js";
import { parseBackendModel } from "../review/backend-selection.js";
import { ReviewCancelledError, ReviewTimeoutError } from "../review/errors.js";
import type { ReviewAssignment } from "../review/provenance.js";
import type { ReviewExecutor, ReviewTiming } from "../review/types.js";
import { prepareReviewServer, releaseOpenCodeDirectory, runOpenCodeReview } from "./review.js";

interface OpenCodeExecutorDependencies {
  prepareServer: typeof prepareReviewServer;
  runReview: typeof runOpenCodeReview;
  releaseDirectory: typeof releaseOpenCodeDirectory;
}

const defaultDependencies: OpenCodeExecutorDependencies = {
  prepareServer: prepareReviewServer,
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
      let reviewServer: RunningServer | undefined;
      const unreportedWarnings: string[] = [];
      const onWarning =
        options.onWarning ?? ((message: string) => unreportedWarnings.push(message));
      options.onStatus?.("Connecting to OpenCode...");
      try {
        signal.throwIfAborted();
        const server = await dependencies.prepareServer(options.review.config, signal);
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
          options.onTelemetry,
        );
        const reviewTiming = createTiming("review-run", "OpenCode review run", reviewStart);
        // Warnings also join failure messages. A diagnostic reaches only a finished review.
        if (server.protocol === "v1") {
          review.report.diagnostics = [...(review.report.diagnostics ?? []), OPENCODE_1_DEPRECATED];
        }

        const result: Awaited<ReturnType<ReviewExecutor["execute"]>> = {
          review,
          timings: [serverTiming, reviewTiming],
        };
        if (effectiveModel !== undefined) result.effectiveModel = effectiveModel;
        return result;
      } catch (error) {
        const warning = unreportedWarnings.length ? ` ${unreportedWarnings.join(" ")}` : "";
        // V2 classifies failures before its asynchronous session cleanup.
        if (reviewServer?.protocol !== "v2") {
          if (options.review.signal?.aborted)
            throw new ReviewCancelledError(`Review cancelled by user.${warning}`, { cause: error });
          if (timeout.aborted && !(error instanceof ReviewTimeoutError))
            throw new ReviewTimeoutError(`OpenCode review timed out.${warning}`, { cause: error });
        }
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

function createTiming(phase: string, label: string, start: number): ReviewTiming {
  return { phase, label, ms: Math.max(0, Math.round(performance.now() - start)) };
}
