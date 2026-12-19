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
  setSessionIdle(idle: boolean, initialPrompt?: boolean): void;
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
  completed?: boolean;
  intermediate?: boolean;
  reconciled?: boolean;
};

export type ReconciliationResult =
  | { kind: "empty" }
  | { kind: "intermediate"; messageId: string; createdAt?: number }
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
  let sessionIdle = false;
  let completion: "streaming" | "streamed" | "stored" | undefined;
  let idleAfterFinish: symbol | undefined;
  // Polls and late stream events can repeat an earlier message throughout this attempt.
  const superseded = new Set<string>();
  const intermediateIds = new Set<string>();
  let lastCheckedLength = 0;
  let reconciliationRunning = false;
  let timeoutRequested = false;

  // Match OpenCode's session cursor (creation time, then message ID). Older
  // payloads can lack timestamps, so keep identities already superseded too.
  const messageOrder = (source?: ReviewTextSource) => {
    if (!source?.messageId) return currentCreatedAt === undefined ? "unknown" : "stale";
    if (source.messageId === currentMessageId) return "current";
    if (currentMessageId === undefined) return "newer";
    // Use arrival history only when the two timestamps cannot be compared.
    // The ordering rule is identical for text, tool metadata and failures.
    if (currentCreatedAt === undefined)
      return superseded.has(source.messageId) ? "stale" : "unknown";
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

  const finishStoredReply = () => {
    if (!sessionIdle || completion !== "stored" || !fullResponse) return false;
    resolveCurrent();
    return true;
  };

  const acceptText = (text: string, source?: ReviewTextSource) => {
    const incomingId = source?.messageId;
    if (settled) return false;
    if (incomingId && source?.intermediate) intermediateIds.add(incomingId);
    const order = messageOrder(source);
    if (incomingId && intermediateIds.has(incomingId)) {
      // Step identity is definitive even if its order is unknown. Only a
      // current or provably newer step can invalidate the buffered reply.
      if (order !== "newer" && order !== "current") return false;
      if (order === "newer" && currentMessageId) superseded.add(currentMessageId);
      if (order === "newer" || source?.createdAt !== undefined)
        currentCreatedAt = source?.createdAt;
      currentMessageId = incomingId;
      currentModel = undefined;
      completion = "streaming";
      idleAfterFinish = undefined;
      fullResponse = "";
      lastCheckedLength = 0;
      return false;
    }
    if (order === "stale") return false;
    // A read started before a finish event can contain the missing text
    // without the finish. Keep both observations for this message only.
    const finalSnapshot = source?.reconciled && source.completed;
    const isNewMessage = incomingId !== undefined && incomingId !== currentMessageId;
    if (isNewMessage) {
      completion = undefined;
      idleAfterFinish = undefined;
    } else if (completion === "stored" && !finalSnapshot) return false;
    if (finalSnapshot) completion = "stored";
    else if (source?.completed) completion = "streamed";
    else if (source?.completed === false) completion ??= "streaming";
    if (isNewMessage) {
      if (currentMessageId !== undefined) superseded.add(currentMessageId);
      currentMessageId = incomingId;
      currentCreatedAt = source?.createdAt;
      currentModel = source?.model;
      fullResponse = text;
      lastCheckedLength = 0;
      if (text) options.onText?.(fullResponse);
    } else if (
      (finalSnapshot && text !== fullResponse) ||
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

    // A closed JSON object can precede a tool-calls finish reason.
    if (completion === "streaming") return false;
    if (finishStoredReply()) return true;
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

  const readSnapshot = async () => {
    const messageAtRequest = currentMessageId;
    return { messageAtRequest, idleAtRequest: idleAfterFinish, result: await options.reconcile() };
  };

  const reconcile = async () => {
    if (settled || reconciliationRunning) return;
    reconciliationRunning = true;
    let refresh = false;
    try {
      const startedBeforeDeadline = !timeoutRequested;
      const poll = await readSnapshot();
      // A poll started before the deadline can miss a later saved review.
      const latest =
        startedBeforeDeadline && timeoutRequested && !settled ? await readSnapshot() : poll;
      if (settled) return;
      // A failed refresh cannot invalidate a completed poll. Keep its original cursor.
      const cause = latest.result.kind === "transport-error" ? latest.result.error : undefined;
      const snapshot = cause ? poll : latest;
      let result = snapshot.result;
      // A persisted snapshot may predate a newer message received over the stream.
      if (result.kind === "text" || result.kind === "review-error") {
        const order = messageOrder(result);
        if (
          order === "stale" ||
          (order === "unknown" && currentMessageId !== snapshot.messageAtRequest)
        ) {
          result = { kind: "empty" };
        }
      }
      if (result.kind === "intermediate") acceptText("", { ...result, intermediate: true });
      if (result.kind === "review-error") {
        settle({ kind: "reject", error: result.error });
        return;
      }
      if (result.kind === "text" && acceptText(result.text, { ...result, reconciled: true }))
        return;
      // A poll already in flight at idle can miss a suffix saved just
      // before idle. Give history one read after that boundary before
      // using the finished stream reply, even if history is still partial.
      if (idleAfterFinish && completion === "streamed" && fullResponse) {
        if (latest.idleAtRequest === idleAfterFinish) resolveCurrent();
        else refresh = true;
        return;
      }
      if (!timeoutRequested) return;
      const suffix = cause ? ` Last session reconciliation error: ${cause.message}` : "";
      settle({
        kind: "reject",
        error: new ReviewTimeoutError(`Review timed out.${suffix}`, cause ? { cause } : undefined),
      });
    } finally {
      reconciliationRunning = false;
      if (refresh) void reconcile();
    }
  };

  const reconcileFinishedStream = () => {
    idleAfterFinish ??= Symbol();
    void reconcile();
  };

  const requestTimeout = () => {
    if (settled) return;
    timeoutRequested = true;
    void reconcile();
  };
  const safetyTimeout = setTimeout(requestTimeout, options.timeoutMs);
  const reconciliationInterval = setInterval(
    () => void reconcile(),
    options.reconciliationIntervalMs ?? 1000,
  );

  return {
    acceptAssistantMessage: ({ text, error, ...source }) => {
      const order = messageOrder(source);
      if (settled) return false;
      if (
        !error &&
        (source.intermediate || (source.messageId && intermediateIds.has(source.messageId)))
      )
        return acceptText("", source);
      if (order === "stale") return false;
      if (error) {
        settle({ kind: "reject", error });
        return false;
      }
      // Untimed metadata alone cannot displace a response already in progress.
      if (!text && order === "unknown") return false;
      return acceptText(text ?? "", source);
    },
    acceptText,
    setSessionIdle: (idle, initialPrompt) => {
      if (settled) return;
      sessionIdle = idle;
      if (!idle) idleAfterFinish = undefined;
      // A retry can still receive an idle event from an earlier prompt.
      if (finishStoredReply()) return;
      if (idle && initialPrompt && completion === "streamed" && fullResponse)
        reconcileFinishedStream();
    },
    finish: () => {
      if (settled) return;
      // Stream closure is final for the session. Reconcile any pending
      // response without waiting for an idle event that can no longer arrive.
      sessionIdle = true;
      if (completion === "streaming" || completion === "streamed") {
        if (completion === "streamed" && fullResponse) reconcileFinishedStream();
        else void reconcile();
        return;
      }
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
