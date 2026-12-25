import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createOpencodeClient, type SessionCreateData } from "@opencode-ai/sdk";
import type { VerifiedTransport } from "./connection.js";
import { z } from "zod";
import { resolveReviewPrompts } from "../review/prompt.js";
import { resolveReviewDocument, SCHEMA_VALIDATION_MAX_ATTEMPTS } from "../review/document.js";
import { ReviewCancelledError, ReviewTimeoutError } from "../review/errors.js";
import {
  createReviewSettlementCoordinator,
  type ReconciliationResult,
  type ReviewTextSource,
} from "./settlement.js";
import {
  extractPermissionRequestFromPayload,
  replyToPermissionRequest,
  sessionPermissions,
  type PermissionRequest,
  type SessionPermissionRule,
} from "./tools.js";
import { parseProviderPayload, type ProviderResponseInput } from "./provider-payload.js";
import { isQuotaOrRateLimitError } from "./quota.js";
import {
  resolveOpenCodeModelFromCatalog,
  splitOpenCodeModel,
  type OpenCodeCatalogModel,
} from "./model-catalog.js";
import {
  AssistantInfoSchema,
  BoundaryValueSchema,
  ErrorDetailsSchema,
  ErrorValueSchema,
  MessagePartSchema,
  OpenCodeEventEnvelopeSchema,
  OpenCodePayloadSchema,
  SessionMessageSchema,
  SessionMessagesResponseSchema,
  SessionResponseSchema,
  SessionStatusSchema,
  type BoundaryValue,
  type OpenCodeEventInput,
  type SessionMessagesResponseInput,
  type SessionResponseInput,
  nonEmptyString,
} from "./wire.js";
export { extractPermissionRequest } from "./tools.js";
export { getAvailableModels } from "./models.js";
export { isQuotaOrRateLimitError };
import {
  formatReasoningVariantGuidance,
  reasoningVariant,
  type ReasoningVariant,
  type ReasoningSelection,
} from "../review/reasoning.js";
import type { ReviewOptions, ReviewResult, ReviewTiming, ReviewUsage } from "../review/types.js";
import { aggregateReviewUsage, parseAssistantUsage } from "../review/usage.js";

type OpencodeDirectoryOptions = { query: { directory: string } };
type OpenCodeClient = ReturnType<typeof createOpencodeClient>;
type ProviderClient = { provider?: { list?: () => Promise<ProviderResponseInput> } };
/** OpenCode accepts `permission` here, but the v1 SDK types leave it out. */
type OpenCodeSessionBody = NonNullable<SessionCreateData["body"]> & {
  permission: SessionPermissionRule[];
};
type OpenCodePromptBody = {
  system?: string;
  model: { providerID: string; modelID: string };
  variant?: string;
  parts: Array<{ type: "text"; text: string }>;
};

const ToolStateSchema = z.object({
  status: BoundaryValueSchema.optional(),
  title: BoundaryValueSchema.optional(),
});
const TextPartSchema = z.object({
  type: z.literal("text"),
  id: z.string(),
  messageID: z.string(),
  text: z.string(),
});
const SessionTextPartSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
  id: z.string().optional(),
  messageID: z.string().optional(),
});
const StoredAssistantModelSchema = z.object({
  info: z.object({ providerID: z.string().min(1), modelID: z.string().min(1) }),
});
const ErrorDataSchema = z.object({ message: BoundaryValueSchema.optional() });
const SessionDataSchema = z.object({
  id: BoundaryValueSchema.optional(),
  permission: BoundaryValueSchema.optional(),
});

type OpenCodeEvent =
  | { type: "permission"; request: PermissionRequest }
  | { type: "session-error"; sessionId: string; error: Error }
  | {
      type: "tool-part";
      sessionId: string;
      tool: string;
      status: string;
      title: string;
    }
  | {
      type: "text-part";
      sessionId: string;
      messageId: string;
      partId: string;
      text: string;
    }
  | {
      type: "assistant-message";
      sessionId: string;
      messageId: string;
      promptId?: string;
      error?: Error;
      usage?: ReviewUsage;
      model?: string;
      createdAt?: number;
      intermediate?: boolean;
      completed?: boolean;
    }
  | { type: "session-status"; sessionId: string; status: string; message?: string }
  | { type: "session-idle"; sessionId: string };

export interface TextPartUpdate {
  messageId: string;
  partId: string;
  text: string;
}

export function updateTextPart(
  textPartsByMessageId: Map<string, Map<string, string>>,
  update: TextPartUpdate,
): string {
  let parts = textPartsByMessageId.get(update.messageId);
  if (!parts) {
    parts = new Map();
    textPartsByMessageId.set(update.messageId, parts);
  }
  parts.set(update.partId, update.text);
  return [...parts.values()].join("");
}

export function normalizeOpenCodeEvent(
  event: OpenCodeEventInput,
  expectedSessionId?: string,
): OpenCodeEvent | undefined {
  const parsedEnvelope = OpenCodeEventEnvelopeSchema.safeParse(event);
  if (!parsedEnvelope.success) return undefined;

  const parsedPayload = OpenCodePayloadSchema.safeParse(parsedEnvelope.data.payload);
  if (!parsedPayload.success) return undefined;
  const { type, properties } = parsedPayload.data;

  const permission = extractPermissionRequestFromPayload(parsedPayload.data, expectedSessionId);
  if (permission) return { type: "permission", request: permission };

  const parsedSessionId = z.string().safeParse(properties["sessionID"]);
  if (
    expectedSessionId !== undefined &&
    parsedSessionId.success &&
    parsedSessionId.data !== expectedSessionId
  ) {
    return undefined;
  }

  if (type === "session.error" && parsedSessionId.success) {
    return {
      type: "session-error",
      sessionId: parsedSessionId.data,
      error: new Error(`OpenCode session failed: ${describeSessionError(properties["error"])}`),
    };
  }

  if (type === "message.part.updated") {
    return normalizeMessagePart(properties["part"], expectedSessionId);
  }

  if (type === "message.updated") {
    return normalizeAssistantMessage(properties["info"], expectedSessionId);
  }

  if (type === "session.status" && parsedSessionId.success) {
    const status = SessionStatusSchema.safeParse(properties["status"]);
    if (!status.success) return undefined;
    const event: OpenCodeEvent = {
      type: "session-status",
      sessionId: parsedSessionId.data,
      status: status.data.type,
    };
    const message = z.string().safeParse(status.data.message);
    if (message.success) event.message = message.data;
    return event;
  }

  if (type === "session.idle" && parsedSessionId.success) {
    return { type: "session-idle", sessionId: parsedSessionId.data };
  }

  return undefined;
}

function normalizeMessagePart(
  part: BoundaryValue | undefined,
  expectedSessionId?: string,
): OpenCodeEvent | undefined {
  const parsedPart = MessagePartSchema.safeParse(part);
  if (!parsedPart.success) return undefined;
  const value = parsedPart.data;
  const sessionId = value.sessionID;
  if (expectedSessionId !== undefined && sessionId !== expectedSessionId) {
    return undefined;
  }

  if (value.type === "tool") {
    const tool = z.string().safeParse(value.tool);
    if (!tool.success) return undefined;

    const state = ToolStateSchema.safeParse(value.state);
    const statusValue = state.success ? z.string().safeParse(state.data.status) : undefined;
    const titleValue = state.success ? z.string().safeParse(state.data.title) : undefined;
    return {
      type: "tool-part",
      sessionId,
      tool: tool.data,
      status: statusValue?.success ? statusValue.data : "unknown",
      title: titleValue?.success ? titleValue.data : tool.data,
    };
  }

  const textPart = TextPartSchema.safeParse(value);
  if (textPart.success) {
    return {
      type: "text-part",
      sessionId,
      messageId: textPart.data.messageID,
      partId: textPart.data.id,
      text: textPart.data.text,
    };
  }

  return undefined;
}

// OpenCode completes individual tool steps before the final assistant reply.
function isIntermediateStep(finish: string | undefined) {
  return finish === "tool-calls" || finish === "unknown";
}

type UsageObservation = { usage: ReviewUsage; attempt: number; completed: boolean };

function normalizeAssistantMessage(
  info: BoundaryValue | undefined,
  expectedSessionId?: string,
): OpenCodeEvent | undefined {
  const parsedInfo = AssistantInfoSchema.safeParse(info);
  if (!parsedInfo.success) return undefined;
  const value = parsedInfo.data;
  if (!value.id.trim()) return undefined;
  if (expectedSessionId !== undefined && value.sessionID !== expectedSessionId) {
    return undefined;
  }

  const usage = parseAssistantUsage(value);
  const event: OpenCodeEvent = {
    type: "assistant-message",
    sessionId: value.sessionID,
    messageId: value.id,
  };
  if (value.parentID) event.promptId = value.parentID;
  if (value.error) {
    event.error = new Error(describeSessionError(value.error) || "Review failed");
  }
  if (usage) event.usage = usage;
  if (value.time) event.createdAt = value.time.created;
  if (value.time?.completed !== undefined) event.completed = true;
  if (value.finish) event.intermediate = isIntermediateStep(value.finish);
  if (value.providerID && value.modelID) event.model = `${value.providerID}/${value.modelID}`;
  return event;
}

export type OpenCodeReviewResult = ReviewResult & { effectiveModel?: string };

/**
 * Run a code review using OpenCode serve.
 * Creates a session, sends the review prompt, and returns a structured report.
 */
export async function runReview(
  options: ReviewOptions,
  requestedModel: string,
  selectedReasoning: ReasoningSelection,
  deadlineSignal: AbortSignal,
  transport: VerifiedTransport,
): Promise<OpenCodeReviewResult> {
  const { directory, config, depth, onProgress, signal: userSignal } = options;
  if (userSignal?.aborted) {
    throw new ReviewCancelledError("Review cancelled by user.");
  }
  const signal = userSignal ? AbortSignal.any([userSignal, deadlineSignal]) : deadlineSignal;

  const port = config.server.port;
  const directoryOptions = opencodeDirectoryOptions(directory);
  const timings: ReviewTiming[] = [];

  // The executor has verified the configured server and owns startup policy.
  const connectStart = performance.now();
  signal.throwIfAborted();
  onProgress?.({ type: "server", message: `Connected to OpenCode on port ${port}.` });
  const client = createOpencodeClient({
    baseUrl: `http://127.0.0.1:${port}`,
    ...transport,
  });
  recordTiming(timings, onProgress, "opencode-connect", "OpenCode client connection", connectStart);

  // Create a new session for this review
  const sessionStart = performance.now();
  const sessionBody: OpenCodeSessionBody = { permission: sessionPermissions(depth) };
  const session = await withOpenCodeDiagnostics("session-create", { port }, () =>
    client.session.create({
      ...directoryOptions,
      body: sessionBody,
      signal,
    }),
  );
  const sessionId = extractSessionId(session);
  assertSessionPermissions(session, sessionBody.permission);
  recordTiming(timings, onProgress, "session-create", "OpenCode session creation", sessionStart);
  onProgress?.({ type: "session", message: "Created review session.", sessionId });

  // Build the review prompt
  const promptStart = performance.now();
  const { system, user: prompt } = resolveReviewPrompts(options);
  recordTiming(timings, onProgress, "prompt-build", "Review prompt build", promptStart);

  // Parse the model string (e.g. "anthropic/claude-sonnet-4-20250514")
  const model = await resolveOpenCodeModelFromCatalog(requestedModel, () =>
    loadV1Catalog(client, directoryOptions, signal),
  );
  const { providerID, modelID } = splitOpenCodeModel(model);
  const reasoning = await resolveReasoningVariant(
    {
      provider: {
        list: () => client.provider.list({ ...directoryOptions, signal }),
      },
    },
    providerID,
    modelID,
    reasoningVariant(selectedReasoning),
  );

  const eventsController = new AbortController();
  const eventSignal = AbortSignal.any([signal, eventsController.signal]);

  const eventStart = performance.now();
  const sseResult = await withOpenCodeDiagnostics("event-stream-connect", { port, sessionId }, () =>
    client.global.event({
      signal: eventSignal,
    }),
  );
  recordTiming(timings, onProgress, "event-stream", "OpenCode event stream connection", eventStart);
  const usageByMessageId = new Map<string, UsageObservation>();
  const promptIds = new Set<string>();
  let promptIdClock = 0n;
  let streamClosed = false;
  let effectiveModel: string | undefined;
  const sessionTimeoutBudgetMs = config.timeout * 1000;
  const sessionTimeoutStartedAt = performance.now();

  const remainingTimeoutMs = () =>
    Math.max(1, sessionTimeoutBudgetMs - (performance.now() - sessionTimeoutStartedAt));

  const createAttempt = () => {
    // OpenCode accepts a caller-supplied user message ID and puts it in the
    // assistant's parentID. Preserve its time-prefixed ID format for ordering.
    const time = BigInt(Date.now()) << 12n;
    promptIdClock = time > promptIdClock ? time : promptIdClock + 1n;
    const promptId = `msg_${BigInt.asUintN(48, promptIdClock).toString(16).padStart(12, "0")}${randomBytes(7).toString("hex")}`;
    promptIds.add(promptId);
    let resolveCandidate!: (text: string) => void;
    let rejectCandidate!: (error: Error) => void;
    const promise = handledAwaitable(
      new Promise<string>((resolve, reject) => {
        resolveCandidate = resolve;
        rejectCandidate = reject;
      }),
    );
    let sessionFailure: Error | undefined;
    const assistants = new Map<string, ReviewTextSource>();
    const textParts = new Map<string, Map<string, string>>();
    const settlement = createReviewSettlementCoordinator({
      timeoutMs: remainingTimeoutMs(),
      reconcile: () =>
        reconcileSessionMessages(
          client,
          directoryOptions,
          sessionId,
          promptId,
          promptIds,
          usageByMessageId,
        ),
      onAbort: () => undefined,
      getTextParts: (id) => textParts.get(id),
      onHistory: ({ messageId, parts, model, createdAt, completed }) => {
        if (!messageId) return;
        const source = assistants.get(messageId) ?? { messageId };
        if (model !== undefined) source.model = model;
        if (createdAt !== undefined) source.createdAt = createdAt;
        source.completed ||= completed === true;
        assistants.set(messageId, source);
        if (!parts) return;
        // Accepted history and subsequent stream updates share the same part identities.
        textParts.set(messageId, new Map(parts));
      },
      onText: (text) => {
        onProgress?.({
          type: "output",
          message: `Review response received (${text.length} chars).`,
          characters: text.length,
        });
      },
      resolve: (text, source) => {
        effectiveModel = source?.model;
        resolveCandidate(text);
      },
      reject: (error) => {
        if (sessionFailure && error instanceof ReviewTimeoutError) {
          rejectCandidate(
            new ReviewTimeoutError(
              `${error.message} Unattributed session failure: ${sessionFailure.message}`,
              { cause: error },
            ),
          );
        } else rejectCandidate(error);
      },
    });
    // Session events carry no prompt ID. On retries the active reply can still
    // succeed, so keep an unowned error only as context for a timeout.
    const onSessionFailure = (error: Error) => {
      if (promptIds.size === 1) return settlement.reject(error);
      sessionFailure = error;
      onProgress?.({
        type: "session",
        sessionId,
        message: `Unattributed session failure: ${error.message}`,
      });
    };
    if (streamClosed) settlement.setSessionIdle(true);
    return {
      promptId,
      promise,
      settlement,
      onSessionFailure,
      assistants,
      textParts,
    };
  };

  let attempt = createAttempt();
  const cancelReview = () => {
    attempt.settlement.reject(new ReviewCancelledError("Review cancelled by user."));
    eventsController.abort();
  };
  const timeoutReview = () => {
    // A deadline still permits the bounded final session read. User cancellation does not.
    attempt.settlement.timeout();
    eventsController.abort();
  };
  userSignal?.addEventListener("abort", cancelReview, { once: true });
  deadlineSignal.addEventListener("abort", timeoutReview, { once: true });
  if (userSignal?.aborted) cancelReview();
  else if (deadlineSignal.aborted) timeoutReview();

  (async () => {
    try {
      for await (const event of sseResult.stream) {
        if (attempt.settlement.isSettled()) continue;

        const normalized = normalizeOpenCodeEvent(event, sessionId);
        if (!normalized) continue;

        switch (normalized.type) {
          case "permission":
            void replyToPermissionRequest(client, normalized.request, onProgress).catch((err) => {
              onProgress?.({
                type: "session",
                message: `OpenCode permission reply failed: ${
                  err instanceof Error ? err.message : String(err)
                }`,
                sessionId,
              });
            });
            break;
          case "session-error":
            attempt.onSessionFailure(normalized.error);
            break;
          case "tool-part":
            onProgress?.({
              type: "tool",
              message: `${normalized.title} (${normalized.status})`,
              tool: normalized.tool,
              status: normalized.status,
            });
            break;
          case "text-part": {
            const parts = attempt.textParts.get(normalized.messageId);
            const previous = parts?.get(normalized.partId);
            if (parts && previous !== normalized.text) {
              const withdrawn =
                previous && !normalized.text.startsWith(previous)
                  ? {
                      text: [...parts.values()].join(""),
                      part: { id: normalized.partId, text: previous },
                    }
                  : undefined;
              attempt.settlement.noteChange(normalized.messageId, withdrawn);
            }
            const text = updateTextPart(attempt.textParts, normalized);
            const source = attempt.assistants.get(normalized.messageId);
            if (source) attempt.settlement.acceptText(text, source);
            break;
          }
          case "assistant-message": {
            if (!normalized.promptId || !promptIds.has(normalized.promptId)) break;
            if (
              normalized.usage &&
              (normalized.completed || !usageByMessageId.get(normalized.messageId)?.completed)
            ) {
              usageByMessageId.set(normalized.messageId, {
                usage: normalized.usage,
                attempt: promptIds.size,
                completed: normalized.completed === true,
              });
            }
            if (normalized.promptId !== attempt.promptId) break;
            const parts = attempt.textParts.get(normalized.messageId);
            const text = parts ? [...parts.values()].join("") : undefined;
            const source = attempt.assistants.get(normalized.messageId) ?? {
              messageId: normalized.messageId,
            };
            if (normalized.model !== undefined) source.model = normalized.model;
            if (normalized.createdAt !== undefined) source.createdAt = normalized.createdAt;
            if (normalized.intermediate !== undefined)
              source.intermediate = normalized.intermediate;
            source.completed ||= normalized.completed === true || normalized.intermediate === false;
            attempt.assistants.set(normalized.messageId, source);
            attempt.settlement.acceptAssistantMessage({ ...source, text, error: normalized.error });
            break;
          }
          case "session-status": {
            attempt.settlement.setSessionIdle(normalized.status === "idle");
            if (normalized.status === "retry") {
              const retryMessage = normalized.message ?? "unknown error";
              onProgress?.({
                type: "session",
                message: `OpenCode retrying: ${retryMessage}`,
                sessionId,
              });
              if (isQuotaOrRateLimitError(retryMessage)) {
                attempt.onSessionFailure(
                  new Error(`Provider quota or rate limit reached: ${retryMessage}`),
                );
              }
            } else {
              onProgress?.({
                type: "session",
                message: `OpenCode session ${normalized.status}.`,
                sessionId,
              });
            }
            break;
          }
          case "session-idle":
            onProgress?.({ type: "idle", message: "OpenCode session is idle." });
            attempt.settlement.setSessionIdle(true);
            break;
          default: {
            const _exhaustive: never = normalized;
            throw new Error(`unexpected OpenCode event: ${String(_exhaustive)}`);
          }
        }
      }

      if (!eventSignal.aborted) {
        streamClosed = true;
        attempt.settlement.finish();
      }
    } catch (streamErr) {
      if (attempt.settlement.isSettled() || eventSignal.aborted) return;
      attempt.settlement.reject(
        describeOpenCodeError(streamErr, "event-stream-read", { port, sessionId }),
      );
    }
  })();

  const sendPrompt = async (text: string, phase: "prompt-send" | "schema-retry-send") => {
    const body: OpenCodePromptBody = {
      model: { providerID, modelID },
      parts: [{ type: "text", text }],
    };
    if (phase === "prompt-send") body.system = system;
    if (reasoning.variant) body.variant = reasoning.variant;
    try {
      await withOpenCodeDiagnostics(phase, { port, sessionId }, async () => {
        const result = await client.session.promptAsync({
          path: { id: sessionId },
          ...directoryOptions,
          body: { ...body, messageID: attempt.promptId },
          signal: eventSignal,
          parseAs: "text",
        });
        // The v1 SDK returns HTTP errors as values. Do not expose the response body,
        // which can contain provider details or credentials.
        if (!result.response.ok) {
          throw new Error(
            `Prompt rejected (HTTP ${result.response.status}). Check the OpenCode server and provider configuration.`,
          );
        }
      });
    } catch (error) {
      // The request may have reached OpenCode before the deadline interrupted its response.
      if (!deadlineSignal.aborted || userSignal?.aborted) throw error;
      attempt.settlement.timeout();
    }
  };

  try {
    onProgress?.({ type: "session", message: "Sending review prompt.", sessionId });
    const promptSendStart = performance.now();
    await sendPrompt(prompt, "prompt-send");
    recordTiming(timings, onProgress, "prompt-send", "OpenCode prompt request", promptSendStart);

    const agentWaitStart = performance.now();
    const resolved = await resolveReviewDocument({
      waitForCandidate: () =>
        withOpenCodeDiagnostics("agent-wait", { port, sessionId }, () => attempt.promise),
      sendRetry: async (userMessage) => {
        onProgress?.({
          type: "session",
          message: `Review JSON failed schema validation; retrying (${promptIds.size + 1}/${SCHEMA_VALIDATION_MAX_ATTEMPTS}).`,
          sessionId,
        });
        attempt.settlement.release();
        attempt = createAttempt();
        await sendPrompt(userMessage, "schema-retry-send");
      },
    });
    recordTiming(timings, onProgress, "agent-wait", "OpenCode review generation", agentWaitStart);

    eventsController.abort();
    const diagnostics = [...(resolved.report.diagnostics ?? []), ...reasoning.diagnostics];
    if (resolved.attempt > 1) {
      diagnostics.push(`Schema validation succeeded on attempt ${resolved.attempt}.`);
    }
    const usage = aggregateReviewUsage([...usageByMessageId.values()].map((entry) => entry.usage));
    const report = { ...resolved.report, timings };
    if (diagnostics.length > 0) report.diagnostics = diagnostics;
    const result: OpenCodeReviewResult = { report, sessionId };
    if (usage) result.usage = usage;
    if (effectiveModel) result.effectiveModel = effectiveModel;

    return result;
  } catch (err) {
    eventsController.abort();
    await client.session
      .abort({
        path: { id: sessionId },
        ...directoryOptions,
        signal: AbortSignal.timeout(5000),
        throwOnError: true,
      })
      .catch(() => {});
    if (userSignal?.aborted) {
      throw new ReviewCancelledError("Review cancelled by user.");
    }
    throw err;
  } finally {
    attempt.settlement.release();
    userSignal?.removeEventListener("abort", cancelReview);
    deadlineSignal.removeEventListener("abort", timeoutReview);
  }
}

async function loadV1Catalog(
  client: OpenCodeClient,
  directoryOptions: OpencodeDirectoryOptions,
  signal?: AbortSignal,
): Promise<OpenCodeCatalogModel[]> {
  const payload = parseProviderPayload(
    await client.provider.list({ ...directoryOptions, signal: signal ?? null }),
  );
  if (!payload) throw new Error("OpenCode returned an invalid model catalog.");
  return payload.all.flatMap((provider) =>
    payload.connected.includes(provider.id)
      ? Object.values(provider.models ?? {}).map((model) => {
          const entry: OpenCodeCatalogModel = { provider: provider.id, id: model.id };
          if (model.status !== undefined) entry.status = model.status;
          return entry;
        })
      : [],
  );
}

export function extractSessionMessageResult(
  response: SessionMessagesResponseInput,
  { promptId }: { promptId: string },
): ReconciliationResult {
  if (!promptId) return { kind: "empty" };
  const parsedResponse = SessionMessagesResponseSchema.safeParse(response);
  if (!parsedResponse.success || !parsedResponse.data.data) return { kind: "empty" };
  const data = parsedResponse.data.data;

  for (let index = data.length - 1; index >= 0; index--) {
    const parsedMessage = SessionMessageSchema.safeParse(data[index]);
    if (!parsedMessage.success) continue;
    const { info, parts } = parsedMessage.data;
    if (!info || info.role !== "assistant" || info.parentID !== promptId) continue;
    const messageId = nonEmptyString(info.id);
    if (!messageId) continue;

    const source: ReviewTextSource = { messageId };
    if (info.time) source.createdAt = info.time.created;
    if (info.error) {
      return {
        kind: "review-error",
        error: new Error(`OpenCode session failed: ${describeSessionError(info.error)}`),
        ...source,
      };
    }

    if (isIntermediateStep(info.finish)) return { kind: "intermediate", ...source, messageId };
    source.completed = info.time?.completed !== undefined || !!info.finish;
    const textParts: string[] = [];
    const identifiedParts = new Map<string, string>();
    for (const part of parts ?? []) {
      const parsedPart = SessionTextPartSchema.safeParse(part);
      if (!parsedPart.success) continue;
      const { id, messageID, text } = parsedPart.data;
      if (messageID !== undefined && messageID !== messageId) continue;
      textParts.push(text);
      if (id) identifiedParts.set(id, text);
    }
    const text = textParts.join("");
    const model = StoredAssistantModelSchema.safeParse(data[index]);
    if (model.success) source.model = `${model.data.info.providerID}/${model.data.info.modelID}`;
    // Without complete, unique IDs, a later part update cannot be matched safely.
    return identifiedParts.size === textParts.length && identifiedParts.size > 0
      ? { kind: "text", text, ...source, parts: identifiedParts }
      : { kind: "text", text, ...source };
  }

  return { kind: "empty" };
}

async function reconcileSessionMessages(
  client: OpenCodeClient,
  directoryOptions: OpencodeDirectoryOptions,
  sessionId: string,
  promptId: string,
  promptIds: ReadonlySet<string>,
  usageByMessageId: Map<string, UsageObservation>,
): Promise<ReconciliationResult> {
  try {
    // A stream update received during this request is fresher than the poll.
    const knownPrompts = new Set(promptIds);
    const usageAtRequest = new Map(usageByMessageId);
    const response = await client.session.messages({
      path: { id: sessionId },
      ...directoryOptions,
      query: { ...directoryOptions.query, limit: 10 },
      signal: AbortSignal.timeout(2000),
      throwOnError: true,
    });
    const superseded = promptIds.size !== knownPrompts.size;
    const messages = SessionMessagesResponseSchema.safeParse(response);
    if (messages.success) {
      // A missed stream event must not lose usage. Each message replaces its
      // previous observation, so repeated polls cannot count it twice.
      for (const message of messages.data.data ?? []) {
        const parsed = SessionMessageSchema.safeParse(message);
        const info = parsed.success ? parsed.data.info : undefined;
        if (info?.role !== "assistant") continue;
        const parentId = nonEmptyString(info.parentID);
        if (!parentId || !knownPrompts.has(parentId)) continue;
        const id = nonEmptyString(info.id);
        const usage = parseAssistantUsage(info);
        if (!id || !usage) continue;
        // An older poll may fill a gap or finalize an unchanged estimate.
        // It cannot replace a newer observation or publish a candidate.
        const current = usageByMessageId.get(id);
        const completed = info.time?.completed !== undefined;
        if (current && current.completed && !completed) continue;
        if (current && current.completed === completed) {
          if (superseded) continue;
          if (current.attempt === knownPrompts.size && current !== usageAtRequest.get(id)) continue;
        }
        usageByMessageId.set(id, { usage, attempt: knownPrompts.size, completed });
      }
    }
    return superseded ? { kind: "empty" } : extractSessionMessageResult(response, { promptId });
  } catch (error) {
    return {
      kind: "transport-error",
      error:
        error instanceof Error
          ? error
          : new Error(`Session reconciliation failed: ${String(error)}`),
    };
  }
}

function describeSessionError(error: BoundaryValue | undefined): string {
  const parsedError = ErrorValueSchema.safeParse(error);
  if (!parsedError.success) return "unknown session error";

  const directMessage = z.string().safeParse(parsedError.data);
  if (directMessage.success && directMessage.data.trim() !== "") return directMessage.data;

  const details = ErrorDetailsSchema.safeParse(parsedError.data);
  if (!details.success) return "unknown session error";

  const nestedData = ErrorDataSchema.safeParse(details.data.data);
  const nestedMessage = nestedData.success ? nonEmptyString(nestedData.data.message) : undefined;
  if (nestedMessage) return nestedMessage;

  const message = nonEmptyString(details.data.message);
  if (message) return message;

  const name = nonEmptyString(details.data.name);
  if (name) return name;

  return "unknown session error";
}

export async function resolveReasoningVariant(
  client: ProviderClient,
  providerID: string,
  modelID: string,
  requestedVariant: ReasoningVariant | undefined,
): Promise<{ variant?: string; diagnostics: string[] }> {
  if (requestedVariant === undefined) {
    return { diagnostics: [] };
  }

  const variant = requestedVariant;
  const model = await getProviderModelMetadata(client, providerID, modelID);
  if (!model) {
    return {
      variant,
      diagnostics: [
        `Could not validate reasoning variant "${variant}" for ${providerID}/${modelID}; sending the backend-native value unchanged. If the backend rejects it, remove the one-review \`--reasoning\` override or run \`diffowl reasoning --reset\` to clear the saved preference.`,
      ],
    };
  }

  if (model.reasoning === false) {
    return {
      diagnostics: [
        `Reasoning variant "${variant}" was requested, but ${providerID}/${modelID} does not advertise reasoning support; continuing with provider default. Remove the one-review \`--reasoning\` override or run \`diffowl reasoning --reset\` to clear the saved preference.`,
      ],
    };
  }

  if (model.variants && !model.variants.has(variant)) {
    return {
      diagnostics: [
        `Reasoning variant "${variant}" was requested, but ${providerID}/${modelID} does not advertise that variant; continuing with provider default. ${formatReasoningVariantGuidance(model.variants)}`,
      ],
    };
  }

  return { variant, diagnostics: [] };
}

type ProviderModelMetadata = {
  reasoning?: boolean;
  variants?: Set<string>;
};

async function getProviderModelMetadata(
  client: ProviderClient,
  providerID: string,
  modelID: string,
): Promise<ProviderModelMetadata | undefined> {
  try {
    const providerList = client.provider?.list;
    if (!providerList) {
      return undefined;
    }

    const payload = parseProviderPayload(await providerList());
    if (!payload) return undefined;
    const provider = payload.all.find((item) => item.id === providerID);
    const models = provider?.models;
    if (!models) return undefined;

    for (const model of Object.values(models)) {
      if (model.id !== modelID) continue;

      const reasoning = model.capabilities?.reasoning ?? model.reasoning;
      const variants = model.variants ? new Set(Object.keys(model.variants)) : undefined;
      const metadata: ProviderModelMetadata = {};
      if (reasoning !== undefined) metadata.reasoning = reasoning;
      if (variants) metadata.variants = variants;
      return metadata;
    }
  } catch {
    // Metadata is advisory only. If it cannot be fetched, let OpenCode decide
    // whether the requested variant is valid for the selected model.
  }

  return undefined;
}

type OpenCodeDiagnosticContext = {
  port: number;
  sessionId?: string;
};

async function withOpenCodeDiagnostics<T>(
  phase: string,
  context: OpenCodeDiagnosticContext,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    throw describeOpenCodeError(err, phase, context);
  }
}

function describeOpenCodeError<Failure>(
  err: Failure,
  phase: string,
  context: OpenCodeDiagnosticContext,
): Error {
  const original = err instanceof Error ? err : new Error(String(err));
  const cause = describeErrorCause(original);
  const details = [
    `phase=${phase}`,
    `server=http://127.0.0.1:${context.port}`,
    ...(context.sessionId ? [`session=${context.sessionId}`] : []),
    `cause=${cause}`,
  ];

  const message = `OpenCode request failed (${details.join(", ")}).`;
  if (original instanceof ReviewTimeoutError)
    return new ReviewTimeoutError(message, { cause: original, phase });
  return new Error(message, { cause: original });
}

function describeErrorCause(err: Error): string {
  const parts = [err.name, err.message].filter(Boolean);
  const cause = err.cause;
  if (cause instanceof Error) {
    parts.push(`cause=${cause.name}: ${cause.message}`);
  } else if (cause) {
    parts.push(`cause=${String(cause)}`);
  }
  return parts.join(": ") || "unknown error";
}

export function opencodeDirectoryOptions(directory: string): OpencodeDirectoryOptions {
  return { query: { directory } };
}

const RELEASE_DIRECTORY_TIMEOUT_MS = 5_000;

/**
 * Disposes the instance the server keeps for `directory`, with its MCP processes and watchers.
 *
 * The server holds one instance per directory until told otherwise. It must be asked while the
 * directory still exists: once the directory is gone the request succeeds but releases nothing.
 */
export async function releaseDirectory(
  directory: string,
  port: number,
  transport: VerifiedTransport,
): Promise<void> {
  const client = createOpencodeClient({ baseUrl: `http://127.0.0.1:${port}`, ...transport });
  await withOpenCodeDiagnostics("instance-dispose", { port }, () =>
    client.instance.dispose({
      ...opencodeDirectoryOptions(directory),
      signal: AbortSignal.timeout(RELEASE_DIRECTORY_TIMEOUT_MS),
      throwOnError: true,
    }),
  );
}

export function handledAwaitable<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {
    // The caller still awaits the original promise. This only prevents Node from
    // terminating if it rejects before the later await is attached.
  });
  return promise;
}

/** Checked before any review content is sent. OpenCode versions before 1.0.224 ignore the rules. */
function assertSessionPermissions(
  response: SessionResponseInput,
  expected: SessionPermissionRule[],
): void {
  const session = SessionDataSchema.safeParse(SessionResponseSchema.parse(response).data);
  if (!isDeepStrictEqual(session.data?.permission, expected)) {
    throw new Error(
      "OpenCode did not apply the review's read-only permissions. Upgrade OpenCode, then restart its server with `diffowl server stop && diffowl server start`.",
    );
  }
}

export function extractSessionId(response: SessionResponseInput): string {
  const parsedResponse = SessionResponseSchema.safeParse(response);
  if (!parsedResponse.success) {
    throw new Error("OpenCode session response missing id.");
  }

  const parsedData = SessionDataSchema.safeParse(parsedResponse.data.data);
  if (!parsedData.success) {
    throw new Error("OpenCode session response missing id.");
  }

  const id = nonEmptyString(parsedData.data.id);
  if (!id) {
    throw new Error("OpenCode session response missing id.");
  }

  return id;
}

function recordTiming(
  timings: ReviewTiming[],
  onProgress: ReviewOptions["onProgress"],
  phase: string,
  label: string,
  start: number,
): void {
  const ms = performance.now() - start;
  timings.push({ phase, label, ms });
  onProgress?.({ type: "timing", message: `${label}: ${formatDuration(ms)}`, phase, ms });
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}
