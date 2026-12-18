import { looksLikeCompleteStructuredReview } from "../review/document.js";
import { ReviewTimeoutError } from "../review/errors.js";

export interface ReviewSettlementCoordinator {
  acceptAssistantMessage(result: {
    text: string | undefined;
    error: Error | undefined;
    messageId?: string;
    model?: string;
  }): boolean;
  acceptText(text: string, source?: ReviewTextSource): boolean;
  finish(): void;
  isSettled(): boolean;
  hasResponse(): boolean;
  reject(error: Error): void;
  resolve(text: string): void;
  /**
   * Stop timers and ignore further events without resolve/reject.
   * Used when the driver already consumed this attempt and is replacing
   * the coordinator. No-op if already settled.
   */
  release(): void;
}

export type ReviewTextSource = { messageId?: string; model?: string; reconciled?: boolean };

export type ReconciliationResult =
  | { kind: "empty" }
  | { kind: "text"; text: string; messageId?: string; model?: string }
  | { kind: "review-error"; error: Error; messageId?: string }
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
  // Polls and late stream events can repeat an earlier message throughout this attempt.
  const superseded = new Set<string>();
  const isSuperseded = (id?: string) => id !== undefined && superseded.has(id);
  let lastCheckedLength = 0;
  let reconciliationRunning = false;
  let timeoutRequested = false;
  let lastReconciliationError: Error | undefined;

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
    if (settled || isSuperseded(incomingId)) return false;

    const isNewMessage = incomingId !== undefined && incomingId !== currentMessageId;
    if (isNewMessage) {
      if (currentMessageId !== undefined) superseded.add(currentMessageId);
      currentMessageId = incomingId;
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
        currentModel = source.model;
      }
      fullResponse = text;
      options.onText?.(fullResponse);
    }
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
      if (
        (result.kind === "text" || result.kind === "review-error") &&
        (isSuperseded(result.messageId) ||
          (currentMessageId !== messageAtRequest && result.messageId !== currentMessageId))
      ) {
        result = { kind: "empty" };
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

  const safetyTimeout = setTimeout(() => {
    timeoutRequested = true;
    void reconcile(true);
  }, options.timeoutMs);
  const reconciliationInterval = setInterval(
    () => void reconcile(false),
    options.reconciliationIntervalMs ?? 1000,
  );

  return {
    acceptAssistantMessage: ({ text, error, messageId, model }) => {
      if (settled || isSuperseded(messageId)) return false;
      if (error) {
        settle({ kind: "reject", error });
        return false;
      }
      if (!text && messageId === undefined) return false;
      const source: ReviewTextSource = {};
      if (messageId !== undefined) source.messageId = messageId;
      if (model !== undefined) source.model = model;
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
    release: () => {
      if (settled) return;
      settled = true;
      clearTimeout(safetyTimeout);
      clearInterval(reconciliationInterval);
    },
  };
}
