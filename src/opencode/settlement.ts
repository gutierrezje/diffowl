import { looksLikeCompleteStructuredReview } from "../review/document.js";
import { ReviewTimeoutError } from "../review/errors.js";

type WithdrawnDraft = { text: string; part?: { id: string; text: string } };

export interface ReviewSettlementCoordinator {
  acceptAssistantMessage(
    result: ReviewTextSource & {
      text: string | undefined;
      error: Error | undefined;
    },
  ): boolean;
  acceptText(text: string, source?: ReviewTextSource): boolean;
  noteChange(messageId: string, draft?: WithdrawnDraft): void;
  finish(): void;
  setSessionIdle(idle: boolean): void;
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
};

export type ReconciliationResult =
  | { kind: "empty" }
  | { kind: "intermediate"; messageId: string; createdAt?: number }
  | ({ kind: "text"; text: string; parts?: Map<string, string> } & ReviewTextSource)
  | ({ kind: "review-error"; error: Error } & ReviewTextSource)
  | { kind: "transport-error"; error: Error };

type HistoryText = Extract<ReconciliationResult, { kind: "text" }>;

type SettlementOutcome =
  | { kind: "resolve"; text: string; source?: ReviewTextSource }
  | { kind: "reject"; error: Error };

// Beyond this bound, only completed history can change a known part.
const MAX_WITHDRAWN_DRAFTS = 8;

export function createReviewSettlementCoordinator(options: {
  timeoutMs: number;
  reconcile: () => Promise<ReconciliationResult>;
  onAbort: () => void;
  onText?: (text: string) => void;
  getTextParts?: (messageId: string) => ReadonlyMap<string, string> | undefined;
  onHistory?: (result: HistoryText) => void;
  resolve: (text: string, source?: ReviewTextSource) => void;
  reject: (error: Error) => void;
  reconciliationIntervalMs?: number;
}): ReviewSettlementCoordinator {
  let settled = false;
  let fullResponse = "";
  let streamedText: string | undefined;
  let revision = 0;
  // Part events can precede the metadata that establishes prompt ownership.
  const changes = new Map<
    string | undefined,
    { revision: number; drafts: WithdrawnDraft[] | null }
  >();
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
    if (!sessionIdle || completion !== "stored") return false;
    resolveCurrent();
    return true;
  };

  const noteChange = (messageId: string | undefined, draft?: WithdrawnDraft) => {
    if (settled || (messageId && intermediateIds.has(messageId))) return;
    const state = changes.get(messageId) ?? { revision: 0, drafts: [] };
    state.revision = ++revision;
    changes.set(messageId, state);
    if (!draft) return;
    if (messageId && superseded.has(messageId)) {
      state.drafts = null;
      return;
    }
    const drafts = state.drafts;
    if (
      drafts === null ||
      drafts.some(
        (prior) =>
          prior.text === draft.text &&
          (!draft.part ||
            (prior.part?.id === draft.part.id && prior.part.text === draft.part.text)),
      )
    )
      return;
    if (drafts.length < MAX_WITHDRAWN_DRAFTS) drafts.push(draft);
    else state.drafts = null;
  };

  const markIntermediate = (id: string) => {
    intermediateIds.add(id);
    changes.delete(id);
  };

  const acceptText = (text: string | undefined, source?: ReviewTextSource | HistoryText) => {
    const incomingId = source?.messageId;
    if (settled) return false;
    if (incomingId && source?.intermediate) markIntermediate(incomingId);
    const order = messageOrder(source);
    if (order === "stale") return false;

    // Tool identity is definitive, even when the step cannot be ordered.
    // An unordered step cannot displace the answer already in progress.
    const toolStep = incomingId !== undefined && intermediateIds.has(incomingId);
    if ((toolStep || text === "") && order === "unknown") return false;
    const isNewMessage = incomingId !== undefined && incomingId !== currentMessageId;
    if (isNewMessage || toolStep) {
      if (isNewMessage) superseded.delete(incomingId);
      if (isNewMessage && currentMessageId !== undefined) {
        superseded.add(currentMessageId);
        // Late timestamps can restore this ID. Keep its revision, release its text.
        const state = changes.get(currentMessageId);
        if (state?.drafts?.length) state.drafts = null;
      }
      if (isNewMessage || source?.createdAt !== undefined) currentCreatedAt = source?.createdAt;
      currentMessageId = incomingId;
      currentModel = undefined;
      completion = toolStep ? "streaming" : undefined;
      idleAfterFinish = undefined;
      fullResponse = "";
      streamedText = undefined;
      lastCheckedLength = 0;
      if (toolStep) return false;
    }

    // A read started before a finish event can contain the missing text
    // without the finish. Keep both observations for this message only.
    const history = source && "kind" in source && source.kind === "text" ? source : undefined;
    const finalSnapshot = history?.completed;
    if (completion === "stored" && !finalSnapshot) return false;
    if (finalSnapshot) completion = "stored";
    else if (source?.completed) completion = "streamed";
    else if (source?.completed === false) completion ??= "streaming";
    // Stream updates contain the current text of all parts, including replacements.
    // A metadata-only finish must use that text even if an older poll was longer.
    if (!history && text !== undefined) {
      // The latest draft can include parts recovered from a poll.
      const previous = fullResponse;
      if (text !== previous && (previous || streamedText !== undefined)) {
        noteChange(currentMessageId, text.startsWith(previous) ? undefined : { text: previous });
      }
      streamedText = text;
    }
    const candidate = history ? text : streamedText;
    if (
      candidate !== undefined &&
      candidate !== fullResponse &&
      (!history || finalSnapshot || candidate.length >= fullResponse.length)
    ) {
      if (history && incomingId === undefined) {
        currentMessageId = undefined;
        currentCreatedAt = undefined;
        currentModel = history.model;
      }
      fullResponse = candidate;
      options.onText?.(fullResponse);
    }
    if (history && candidate === fullResponse) options.onHistory?.(history);
    if (incomingId !== undefined && source?.createdAt !== undefined)
      currentCreatedAt = source.createdAt;
    if (source?.model !== undefined && (incomingId !== undefined || candidate === fullResponse))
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
    const read = {
      messageAtRequest: currentMessageId,
      revisionAtRequest: revision,
      hadText: streamedText !== undefined,
      completionAtRequest: completion,
      idleAtRequest: idleAfterFinish,
      result: await options.reconcile(),
    };
    // A superseded step still identifies a tool, even if a refresh replaces this read.
    if (read.result.kind === "intermediate") markIntermediate(read.result.messageId);
    // A newer unfinished reply supersedes the old finish even if a refresh fails.
    const observed = usableResult(read);
    if (observed.kind === "intermediate") acceptText("", { ...observed, intermediate: true });
    if (
      !settled &&
      observed.kind === "text" &&
      observed.completed === false &&
      observed.messageId &&
      observed.messageId !== currentMessageId
    ) {
      acceptText(observed.text, observed);
    }
    return read;
  };

  type HistoryRead = Awaited<ReturnType<typeof readSnapshot>>;

  // A read rejected here is also unavailable for the final idle or deadline check.
  const usableResult = (read: HistoryRead): ReconciliationResult => {
    const { result } = read;
    if (result.kind === "empty" || result.kind === "transport-error") return result;
    const order = messageOrder(result);
    if (order === "stale" || (order === "unknown" && read.messageAtRequest !== currentMessageId)) {
      return { kind: "empty" };
    }
    if (result.kind !== "text") return result;
    // A first part can race a complete history entry. Replacements invalidate
    // earlier reads even if the stream returns to the same prefix.
    const state = changes.get(result.messageId);
    const revised = state && state.revision > read.revisionAtRequest;
    if (result.completed && !revised) return result;
    // A missing part can precede the text we received. Without part IDs,
    // only an extension of the combined stream is unambiguous.
    const known = result.messageId ? options.getTextParts?.(result.messageId) : undefined;
    // A poll can be the first event to identify the owner of buffered parts.
    const current = known
      ? [...known.values()].join("")
      : order === "current"
        ? streamedText
        : undefined;
    // A stale body cannot invalidate a newer, verified parent and message ID.
    const fallback: ReconciliationResult =
      known && order !== "current" && current !== undefined
        ? { ...result, text: current, parts: new Map(known), completed: false }
        : { kind: "empty" };
    if (revised) return fallback;
    if (current === undefined) return result;
    const candidate = result.text;
    const compatible =
      known && result.parts ? preservesParts(known, result.parts) : candidate.startsWith(current);
    if (!compatible) return fallback;
    if (candidate === current) return result;
    // A recovered marker can shift every offset in the combined text.
    // Compare a withdrawn part by ID when both snapshots identify it.
    if (!state) return result;
    // After releasing drafts, history may fill gaps if every known part is unchanged.
    if (state.drafts === null) {
      const parts = result.parts;
      return known && parts && [...known].every(([id, text]) => parts.get(id) === text)
        ? result
        : fallback;
    }
    const safe = state.drafts.every(({ text, part }) => {
      const before = part && known?.get(part.id);
      const after = part && result.parts?.get(part.id);
      return part && before !== undefined && after !== undefined
        ? avoidsDraft(part.text, before, after)
        : avoidsDraft(text, current, candidate);
    });
    return safe ? result : fallback;
  };

  const needsRefresh = (read: HistoryRead) => {
    const advanced =
      read.messageAtRequest !== currentMessageId ||
      (changes.get(currentMessageId)?.revision ?? 0) > read.revisionAtRequest ||
      read.completionAtRequest !== completion ||
      (!read.hadText && streamedText !== undefined);
    if (!advanced) return false;
    const result = usableResult(read);
    // A prefix can be compatible with the stream but still unable to settle it.
    if (result.kind === "text" && !result.completed) {
      return (
        result.messageId !== currentMessageId ||
        completion !== "streamed" ||
        !looksLikeCompleteStructuredReview(result.text)
      );
    }
    return result.kind === "empty" || result.kind === "transport-error";
  };

  const reconcile = async () => {
    if (settled || reconciliationRunning) return;
    reconciliationRunning = true;
    let refresh = false;
    try {
      const startedBeforeDeadline = !timeoutRequested;
      let poll = await readSnapshot();
      // Idle and the deadline can overlap. Each gets at most one refresh,
      // including when the deadline fires during the idle read.
      if (!settled && !timeoutRequested && idleAfterFinish && needsRefresh(poll)) {
        poll = await readSnapshot();
      }
      const needsDeadlineRead = timeoutRequested && (startedBeforeDeadline || needsRefresh(poll));
      const latest = needsDeadlineRead && !settled ? await readSnapshot() : poll;
      if (settled) return;
      // A failed refresh cannot invalidate a completed poll. Keep its original cursor.
      const cause = latest.result.kind === "transport-error" ? latest.result.error : undefined;
      const snapshot = cause ? poll : latest;
      const result = usableResult(snapshot);
      if (result.kind === "review-error") {
        settle({ kind: "reject", error: result.error });
        return;
      }
      if (result.kind === "text" && acceptText(result.text, result)) return;
      // A poll already in flight at idle can miss a suffix saved just
      // before idle. Give history one read after that boundary before
      // using the finished stream reply, even if history is still partial.
      // A failed read cannot establish that a metadata-only reply was empty.
      const missingBody = cause && streamedText === undefined && !fullResponse;
      if (idleAfterFinish && completion === "streamed" && !missingBody) {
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
      return acceptText(text, source);
    },
    acceptText,
    noteChange,
    setSessionIdle: (idle) => {
      if (settled) return;
      sessionIdle = idle;
      if (!idle) idleAfterFinish = undefined;
      // An idle event from an earlier prompt cannot finish an active stream.
      if (finishStoredReply()) return;
      if (idle && completion === "streamed") reconcileFinishedStream();
    },
    finish: () => {
      if (settled) return;
      // Stream closure is final for the session. Reconcile any pending
      // response without waiting for an idle event that can no longer arrive.
      sessionIdle = true;
      if (finishStoredReply()) return;
      if (completion === "streaming" || completion === "streamed") {
        if (completion === "streamed") reconcileFinishedStream();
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

// History can fill gaps or extend a part, but cannot reorder or replace known parts.
function preservesParts(known: ReadonlyMap<string, string>, history: ReadonlyMap<string, string>) {
  const remaining = known.entries();
  let next = remaining.next();
  for (const [id, text] of history) {
    if (next.done) return true;
    if (id !== next.value[0]) continue;
    if (!text.startsWith(next.value[1])) return false;
    next = remaining.next();
  }
  return next.done;
}

function avoidsDraft(draft: string, current: string, candidate: string) {
  return (
    candidate === current ||
    draft.length <= current.length ||
    (!draft.startsWith(candidate) && !candidate.startsWith(draft))
  );
}
