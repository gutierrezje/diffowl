import { z } from "zod";

/** The runtime cannot be used, but the check itself finished safely. */
export class RuntimeUnavailableError extends Error {
  override name = "RuntimeUnavailableError";
}

export class ReviewCancelledError extends Error {
  override name = "ReviewCancelledError";
}

export class ReviewTimeoutError extends Error {
  override name = "ReviewTimeoutError";
  readonly kind = "timeout";
  readonly phase: string | undefined;

  constructor(message: string, options?: ErrorOptions & { phase?: string }) {
    super(message, options);
    this.phase = options?.phase;
  }
}

export class ReviewInputTooLargeError extends Error {
  override name = "ReviewInputTooLargeError";
  readonly kind = "input-too-large";
  readonly actualChars: number;
  readonly maxChars: number;

  constructor(actualChars: number, maxChars: number) {
    super(
      `Review input has ${actualChars.toLocaleString("en-US")} characters; the limit is ${maxChars.toLocaleString("en-US")}. Supplemental context is omitted to fit, but the changed diff is never truncated, so review a smaller change: split it into smaller commits or a narrower range.`,
    );
    this.actualChars = actualChars;
    this.maxChars = maxChars;
  }
}

export const ReviewExecutionFailureSchema = z.union([
  z.instanceof(ReviewCancelledError).transform((cause) => ({
    cause,
    terminalOutcome: "cancelled" as const,
  })),
  z.instanceof(ReviewTimeoutError).transform((cause) => ({
    cause,
    terminalOutcome: "timed-out" as const,
  })),
  z.instanceof(Error).transform((cause) => ({
    cause,
    terminalOutcome: "failed" as const,
  })),
]);

export type ReviewExecutionFailure = z.output<typeof ReviewExecutionFailureSchema>;
