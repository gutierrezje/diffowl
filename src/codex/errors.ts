import { ReviewInputTooLargeError } from "../review/errors.js";
import type { AppServerRpcError } from "./app-server-peer.js";
import { isFiniteNumber, isRecord } from "./types.js";

export type CodexReviewErrorKind =
  | "protocol"
  | "authentication"
  | "policy-violation"
  | "turn-failed"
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

export function codexProtocolError(context: string): CodexReviewError {
  return new CodexReviewError("protocol", `Invalid Codex App Server payload: ${context}.`);
}

// App Server rejects oversized input before any provider work, with the limit in `data`. The
// review pipeline checks the same limit first; this catches a provider whose limit changed.
export function inputTooLargeError(
  rpcError: AppServerRpcError | undefined,
): ReviewInputTooLargeError | undefined {
  const data = rpcError?.data;
  if (!isRecord(data) || data["input_error_code"] !== "input_too_large") return undefined;
  const actual = data["actual_chars"];
  const max = data["max_chars"];
  if (!isFiniteNumber(actual) || !isFiniteNumber(max)) return undefined;
  return new ReviewInputTooLargeError(actual, max);
}
