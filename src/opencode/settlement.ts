import { looksLikeCompleteStructuredReview } from "../review/document.js";
import { ReviewTimeoutError } from "../review/errors.js";

export interface ReviewSettlementCoordinator {
  acceptAssistantMessage(
    result: ReviewTextSource & {
      text: string | undefined;
      error: Error | undefined;
    },
  ): boolean;
  acceptText(text: string, source?: ReviewTextSource): boolean;
  finish(): void;
  isSettled(): boolean;
  hasResponse(): boolean;
  reject(error: Error): void;
  resolve(text: string): void;
  timeout(): void;
  /**
   * Stop timers and ignore further events without resolve/reject.
   * Used when the driver already consumed this attempt and is replacing
   * the coordinator. No-op if already settled.
   */
  release(): void;
}

export type ReviewTextSource = {
  messageId?: string;
  model?: string;
  createdAt?: number;
  reconciled?: boolean;
};

export type ReconciliationResult =
  | { kind: "empty" }
  | ({ kind: "text"; text: string } & ReviewTextSource)
  | ({ kind: "review-error"; error: Error } & ReviewTextSource)
  | { kind: "transport-error"; error: Error };

type SettlementOutcome =
  | { kind: "resolve"; text: string; source?: ReviewTextSource }
  | { kind: "reject"; error: Error };

export function createReviewSettlementCoordinator(options: {
  timeoutMs: number;
  reconcile: () => Promise<ReconciliationResult>;
  onAbort: () => void;
  onText?: (text: string) => void;
  resolve: (text: string, source?: ReviewTextSource) => void;
  reject: (error: Error) => void;
  reconciliationIntervalMs?: number;
}): ReviewSettlementCoordinator {
  let settled = false;
  let fullResponse = "";
  let currentMessageId: string | undefined;
  let currentModel: string | undefined;
  let currentCreatedAt: number | undefined;
  // Polls and late stream events can repeat an earlier message throughout this attempt.
  const superseded = new Set<string>();
  let lastCheckedLength = 0;
  let reconciliationRunning = false;
  let timeoutRequested = false;
  let lastReconciliationError: Error | undefined;

  // Match OpenCode's session cursor (creation time, then message ID). Older
  // payloads can lack timestamps, so keep identities already superseded too.
  const messageOrder = (source?: ReviewTextSource) => {
    if (!source?.messageId) return currentCreatedAt === undefined ? "unknown" : "stale";
    if (source.messageId === currentMessageId) return "current";
    if (superseded.has(source.messageId)) return "stale";
    if (currentMessageId === undefined) return "newer";
    if (currentCreatedAt === undefined) return "unknown";
    // Once there is timestamped evidence, an unorderable ID cannot displace it.
    if (source.createdAt === undefined) return "stale";
    if (source.createdAt === currentCreatedAt)
      return source.messageId < currentMessageId ? "stale" : "newer";
    return source.createdAt < currentCreatedAt ? "stale" : "newer";
  };

  const settle = (outcome: SettlementOutcome) => {
    if (settled) return;
    settled = true;
    clearTimeout(safetyTimeout);
    clearInterval(reconciliationInterval);
    if (outcome.kind === "resolve") {
      if (outcome.source) options.resolve(outcome.text, outcome.source);
      else options.resolve(outcome.text);
      return;
    }
    options.onAbort();
    options.reject(outcome.error);
  };

  const resolveCurrent = () => {
    const source: ReviewTextSource = {};
    if (currentMessageId !== undefined) source.messageId = currentMessageId;
    if (currentModel !== undefined) source.model = currentModel;
    settle(
      Object.keys(source).length
        ? { kind: "resolve", text: fullResponse, source }
        : { kind: "resolve", text: fullResponse },
    );
  };

  const acceptText = (text: string, source?: ReviewTextSource) => {
    const incomingId = source?.messageId;
    if (settled || messageOrder(source) === "stale") return false;

    const isNewMessage = incomingId !== undefined && incomingId !== currentMessageId;
    if (isNewMessage) {
      if (currentMessageId !== undefined) superseded.add(currentMessageId);
      currentMessageId = incomingId;
      currentCreatedAt = source?.createdAt;
      currentModel = source?.model;
      fullResponse = text;
      lastCheckedLength = 0;
      if (text) options.onText?.(fullResponse);
    } else if (
      text.length > fullResponse.length ||
      (source?.reconciled && text.length === fullResponse.length && text !== fullResponse)
    ) {
      if (source?.reconciled && incomingId === undefined && text !== fullResponse) {
        currentMessageId = undefined;
        currentCreatedAt = undefined;
        currentModel = source.model;
      }
      fullResponse = text;
      options.onText?.(fullResponse);
    }
    if (incomingId !== undefined && source?.createdAt !== undefined)
      currentCreatedAt = source.createdAt;
    if (source?.model !== undefined && (incomingId !== undefined || text === fullResponse))
      currentModel = source.model;

    const trimmed = fullResponse.trim();
    const endsWithBrace = trimmed.endsWith("}");
    const lengthDelta = fullResponse.length - lastCheckedLength;
    if (lengthDelta > 500 || endsWithBrace) {
      lastCheckedLength = fullResponse.length;
      if (looksLikeCompleteStructuredReview(fullResponse)) {
        resolveCurrent();
        return true;
      }
    }
    return false;
  };

  const reconcile = async (isTimeout: boolean) => {
    if (settled || reconciliationRunning) return;
    reconciliationRunning = true;
    try {
      const messageAtRequest = currentMessageId;
      let result = await options.reconcile();
      // A persisted snapshot may predate a newer message received over the stream.
      if (result.kind === "text" || result.kind === "review-error") {
        const order = messageOrder(result);
        if (order === "stale" || (order === "unknown" && currentMessageId !== messageAtRequest)) {
          result = { kind: "empty" };
        }
      }
      switch (result.kind) {
        case "review-error":
          settle({ kind: "reject", error: result.error });
          return;
        case "transport-error":
          lastReconciliationError = result.error;
          break;
        case "text":
          lastReconciliationError = undefined;
          if (acceptText(result.text, { ...result, reconciled: true })) return;
          break;
        case "empty":
          lastReconciliationError = undefined;
          break;
      }
      if (isTimeout || timeoutRequested) {
        const suffix = lastReconciliationError
          ? ` Last session reconciliation error: ${lastReconciliationError.message}`
          : "";
        settle({
          kind: "reject",
          error: new ReviewTimeoutError(
            `Review timed out.${suffix}`,
            lastReconciliationError ? { cause: lastReconciliationError } : undefined,
          ),
        });
      }
    } finally {
      reconciliationRunning = false;
    }
  };

  const requestTimeout = () => {
    if (settled) return;
    timeoutRequested = true;
    void reconcile(true);
  };
  const safetyTimeout = setTimeout(requestTimeout, options.timeoutMs);
  const reconciliationInterval = setInterval(
    () => void reconcile(false),
    options.reconciliationIntervalMs ?? 1000,
  );

  return {
    acceptAssistantMessage: ({ text, error, ...source }) => {
      const order = messageOrder(source);
      if (settled || order === "stale") return false;
      if (error) {
        settle({ kind: "reject", error });
        return false;
      }
      // Untimed metadata alone cannot displace a response already in progress.
      if (!text && order === "unknown") return false;
      return acceptText(text ?? "", source);
    },
    acceptText,
    finish: () => {
      if (settled) return;
      if (fullResponse.length > 0) {
        resolveCurrent();
        return;
      }
      settle({
        kind: "reject",
        error: new Error("OpenCode event stream ended before a complete review was received."),
      });
    },
    isSettled: () => settled,
    hasResponse: () => fullResponse.length > 0,
    reject: (error) => settle({ kind: "reject", error }),
    resolve: (text) => settle({ kind: "resolve", text }),
    timeout: requestTimeout,
    release: () => {
      if (settled) return;
      settled = true;
      clearTimeout(safetyTimeout);
      clearInterval(reconciliationInterval);
    },
  };
}
