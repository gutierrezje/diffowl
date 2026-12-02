import type { AppServerRpcError } from "./app-server-peer.js";
import { isFiniteNumber, isRecord } from "./types.js";

export type CodexReviewErrorKind =
  | "protocol"
  | "authentication"
  | "policy-violation"
  | "turn-failed"
  | "input-too-large"
  | "timeout"
  | "repository-mutated"
  | "teardown-failed";

export class CodexReviewError extends Error {
  readonly kind: CodexReviewErrorKind;

  constructor(kind: CodexReviewErrorKind, message: string) {
    super(message);
    this.name = "CodexReviewError";
    this.kind = kind;
  }
}

export class CodexTimeoutError extends CodexReviewError {
  readonly phase: string;

  constructor(phase: string) {
    super("timeout", `Codex App Server timed out during ${phase}.`);
    this.name = "CodexTimeoutError";
    this.phase = phase;
  }
}

export class CodexInputTooLargeError extends CodexReviewError {
  readonly actualChars: number;
  readonly maxChars: number;

  constructor(actualChars: number, maxChars: number) {
    super(
      "input-too-large",
      `Review input has ${actualChars.toLocaleString("en-US")} characters; Codex accepts at most ${maxChars.toLocaleString("en-US")}.`,
    );
    this.name = "CodexInputTooLargeError";
    this.actualChars = actualChars;
    this.maxChars = maxChars;
  }
}

export function codexProtocolError(context: string): CodexReviewError {
  return new CodexReviewError("protocol", `Invalid Codex App Server payload: ${context}.`);
}

// App Server rejects oversized input before any provider work, with the limit in `data`.
export function inputTooLargeError(
  rpcError: AppServerRpcError | undefined,
): CodexInputTooLargeError | undefined {
  const data = rpcError?.data;
  if (!isRecord(data) || data["input_error_code"] !== "input_too_large") return undefined;
  const actual = data["actual_chars"];
  const max = data["max_chars"];
  if (!isFiniteNumber(actual) || !isFiniteNumber(max)) return undefined;
  return new CodexInputTooLargeError(actual, max);
}
