import { CODEX_REVIEW_CLOSE_TIMEOUT_MS, getCodexExecutable } from "./runtime.js";
import type { ReviewExecutor, ReviewTiming } from "../review/types.js";
import { ReviewCancelledError, ReviewTimeoutError } from "../review/errors.js";
import {
  inspectCodexProtocol,
  ProtocolCancelledError,
  ProtocolTimeoutError,
  type ProtocolEvidenceOptions,
} from "./protocol-evidence.js";
import { CodexTimeoutError, executeCodexReview, type CodexReviewInput } from "./review-runner.js";

export type CodexCommandOptions = {
  executable: string;
  prefixArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
};

export type CodexReviewExecutorOptions = {
  command?: CodexCommandOptions;
  model: string;
  reasoningVariant?: string | undefined;
  protocolTimeoutMs?: number;
  interruptTimeoutMs?: number;
  closeTimeoutMs?: number;
  includeIgnoredRepositoryPaths?: boolean;
};

export function createCodexReviewExecutor(options: CodexReviewExecutorOptions): ReviewExecutor {
  const command = options.command ?? { executable: getCodexExecutable() };
  return {
    execute: async (input) => {
      input.onStatus?.("Checking Codex compatibility...");
      const deadline = performance.now() + input.review.config.timeout * 1_000;
      const protocolStart = performance.now();
      try {
        const protocolOptions: ProtocolEvidenceOptions = {
          executable: command.executable,
          timeoutMs: Math.min(
            options.protocolTimeoutMs ?? 30_000,
            remainingTimeout(deadline, "protocol-check"),
          ),
        };
        if (command.prefixArgs !== undefined) protocolOptions.prefixArgs = command.prefixArgs;
        if (command.env !== undefined) protocolOptions.env = command.env;
        if (input.review.signal !== undefined) protocolOptions.signal = input.review.signal;
        await inspectCodexProtocol(protocolOptions);
      } catch (error) {
        if (error instanceof ProtocolCancelledError && input.review.signal?.aborted) {
          throw new ReviewCancelledError("Review cancelled by user.");
        }
        if (error instanceof ProtocolTimeoutError || error instanceof CodexTimeoutError) {
          throw new ReviewTimeoutError(error.message, { cause: error, phase: error.phase });
        }
        throw error;
      }
      const protocolTiming = createTiming(
        "protocol-check",
        "Codex protocol compatibility",
        protocolStart,
      );

      input.onStatus?.("Reviewing changes with Codex...");
      const reviewStart = performance.now();
      let reviewTimeoutMs: number;
      try {
        reviewTimeoutMs = remainingTimeout(deadline, "review-startup");
      } catch (error) {
        if (error instanceof CodexTimeoutError) {
          throw new ReviewTimeoutError(error.message, { cause: error, phase: error.phase });
        }
        throw error;
      }
      const reviewOptions: CodexReviewInput = {
        ...input.review,
        executable: command.executable,
        args: [...(command.prefixArgs ?? []), "app-server", "--stdio"],
        model: options.model,
        timeoutMs: reviewTimeoutMs,
        interruptTimeoutMs: options.interruptTimeoutMs ?? 5_000,
        closeTimeoutMs: options.closeTimeoutMs ?? CODEX_REVIEW_CLOSE_TIMEOUT_MS,
        includeIgnoredRepositoryPaths: options.includeIgnoredRepositoryPaths ?? false,
      };
      if (options.reasoningVariant !== undefined) {
        reviewOptions.reasoningVariant = options.reasoningVariant;
      }
      if (command.env !== undefined) reviewOptions.env = command.env;
      if (input.onWarning !== undefined) reviewOptions.onWarning = input.onWarning;
      if (input.onTelemetry !== undefined) reviewOptions.onTelemetry = input.onTelemetry;
      let outcome: Awaited<ReturnType<typeof executeCodexReview>>;
      try {
        outcome = await executeCodexReview(reviewOptions);
      } catch (error) {
        if (error instanceof CodexTimeoutError) {
          throw new ReviewTimeoutError(error.message, { cause: error, phase: error.phase });
        }
        throw error;
      }
      const reviewTiming = createTiming("review-run", "Codex review run", reviewStart);
      const shutdownMs = Math.round(outcome.closeElapsedMs);
      reviewTiming.ms = Math.max(0, reviewTiming.ms - shutdownMs);

      return {
        review: outcome.reviewResult,
        timings: [
          protocolTiming,
          reviewTiming,
          { phase: "shutdown", label: "Codex App Server shutdown", ms: shutdownMs },
        ],
        effectiveModel: outcome.evidence.effectiveModel,
      };
    },
  };
}

function remainingTimeout(deadline: number, phase: string): number {
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw new CodexTimeoutError(phase);
  return remaining;
}

function createTiming(phase: string, label: string, start: number): ReviewTiming {
  return { phase, label, ms: Math.max(0, Math.round(performance.now() - start)) };
}
