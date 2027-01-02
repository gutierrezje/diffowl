import type {
  ModelRef,
  OpenCodeClient,
  PermissionRule,
  SessionInfo,
  SessionMessageInfo,
  V2Event,
} from "@opencode/client";
import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { resolveReviewDocument } from "../review/document.js";
import { ReviewCancelledError, ReviewTimeoutError } from "../review/errors.js";
import { resolveReviewPrompts } from "../review/prompt.js";
import {
  formatReasoningVariantGuidance,
  reasoningVariant,
  type ReasoningSelection,
} from "../review/reasoning.js";
import type { ReviewExecutorOptions, ReviewOptions, ReviewUsage } from "../review/types.js";
import { aggregateReviewUsage } from "../review/usage.js";
import type { OpenCodeReviewResult } from "./client.js";
import { splitOpenCodeModel } from "./model-catalog.js";
import { loadV2Catalog, resolveV2Model } from "./v2-models.js";
import { waitForV2Value } from "./v2-readiness.js";
import { createV2Client, reviewAgent, reviewPermissions } from "./v2-server.js";
import type { V2Server } from "./server.js";

const EVENT_TYPES = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.text.delta",
  "session.reasoning.delta",
  "session.tool.called",
  "permission.asked",
  "form.created",
] as const;

export async function runV2Review(
  options: ReviewOptions,
  requestedModel: string,
  reasoning: ReasoningSelection,
  server: V2Server,
  timeout: AbortSignal,
  onWarning?: (message: string) => void,
  onTelemetry?: ReviewExecutorOptions["onTelemetry"],
): Promise<OpenCodeReviewResult> {
  const { directory, config, onProgress } = options;
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let stopPrompt: (() => Promise<string | undefined>) | undefined;
  let stream: AsyncIterator<unknown> | undefined;
  const eventsController = new AbortController();
  const usage: ReviewUsage[] = [];
  try {
    signal.throwIfAborted();
    const client = await createV2Client(config.server.port, server);
    const { system, user } = resolveReviewPrompts(options);
    const agentId = reviewAgent(system);
    // A newly opened location may not have loaded its configured agents yet.
    const agent = await waitForV2Value(async (requestSignal) => {
      const agents = await client.agent.list(
        { location: { directory } },
        { signal: requestSignal },
      );
      return agents.data.find((entry) => entry.id === agentId);
    }, signal);
    // Check the effective definition before sending any review content.
    if (
      !agent ||
      agent.mode !== "primary" ||
      agent.system !== system ||
      !hasReadOnlyAgentPermissions(agent.permissions)
    ) {
      throw new Error(
        "OpenCode 2 is missing the DiffOwl review agent or its read-only policy. Restart the server with `diffowl server stop && diffowl server start`.",
      );
    }
    const variant = reasoningVariant(reasoning);
    const { model, metadata } = await resolveV2Model(
      requestedModel,
      variant !== undefined,
      (requestSignal) => loadV2Catalog(client, directory, requestSignal),
      signal,
    );
    const { providerID, modelID } = splitOpenCodeModel(model);
    const diagnostics: string[] = [];
    const variants = metadata?.variants;
    const unsupported = variant !== undefined && variants && !variants.includes(variant);
    if (unsupported) {
      diagnostics.push(
        `Reasoning variant "${variant}" was requested, but ${model} does not advertise that variant; continuing with provider default. ${formatReasoningVariantGuidance(variants)}`,
      );
    }

    const permissions = reviewPermissions(options.depth);
    const sessionModel =
      variant !== undefined && !unsupported
        ? { id: modelID, providerID, variant }
        : { id: modelID, providerID };
    const session = await client.session.create(
      {
        location: { directory },
        title: "DiffOwl review",
        agent: agentId,
        model: sessionModel,
        permissions,
      },
      { signal },
    );
    const sessionId = session.id;
    validateV2Session(session, agentId, permissions, sessionModel);
    onProgress?.({ type: "session", message: "Created review session.", sessionId });
    const eventSignal = AbortSignal.any([signal, eventsController.signal]);
    const iterator = client.event
      .subscribe({ types: EVENT_TYPES, signal: eventSignal })
      [Symbol.asyncIterator]();
    stream = iterator;
    const connected = await iterator.next();
    if (connected.done || connected.value.type !== "server.connected") {
      throw new Error("OpenCode 2 event stream did not connect.");
    }

    let promptId = "";
    let turn = 0;
    const send = async (message: string) => {
      signal.throwIfAborted();
      stopPrompt = () => stopV2Session(client, sessionId);
      onTelemetry?.({ type: "phase", phase: "turn-start", attempt: ++turn });
      const prompt = await client.session.prompt(
        { sessionID: session.id, text: message },
        { signal },
      );
      promptId = prompt.id;
    };
    await send(user);
    onProgress?.({ type: "session", message: "Sent review prompt.", sessionId });

    const resolved = await resolveReviewDocument({
      waitForCandidate: async () => {
        const attempt = await waitForV2Attempt(client, session.id, promptId, eventSignal, () =>
          nextV2Success(iterator, client, session.id, eventSignal, onProgress, onTelemetry),
        );
        stopPrompt = undefined;
        if (attempt.kind === "failed")
          throw new Error(
            `OpenCode session ${attempt.outcome}${attempt.error ? `: ${attempt.error}` : "."}`,
          );
        validateAttemptModels(attempt.models, sessionModel);
        usage.push(...attempt.usage);
        return attempt.text;
      },
      onValidation: async (outcome, attempt) => {
        onTelemetry?.({ type: "phase", phase: "validation-repair", attempt });
        onTelemetry?.({ type: "validation", outcome });
      },
      sendRetry: async (message) => {
        onProgress?.({
          type: "session",
          message: "Review JSON failed schema validation; retrying.",
          sessionId: session.id,
        });
        await send(message);
      },
    });
    if (resolved.attempt > 1)
      diagnostics.push(`Schema validation succeeded on attempt ${resolved.attempt}.`);
    const report = { ...resolved.report };
    if (diagnostics.length) report.diagnostics = [...(report.diagnostics ?? []), ...diagnostics];
    const result: OpenCodeReviewResult = { report, sessionId, effectiveModel: model };
    const totalUsage = aggregateReviewUsage(usage);
    if (totalUsage) result.usage = totalUsage;
    return result;
  } catch (error) {
    onTelemetry?.({ type: "provider-finished" });
    // Interrupting the session can outlast the review deadline.
    const cancelled = options.signal?.aborted;
    const timedOut = timeout.aborted;
    eventsController.abort();
    const cleanup = await stopPrompt?.();
    if (cleanup) onWarning?.(cleanup);
    const suffix = cleanup && !onWarning ? ` ${cleanup}` : "";
    if (cancelled)
      throw new ReviewCancelledError(`Review cancelled by user.${suffix}`, { cause: error });
    if (timedOut)
      throw new ReviewTimeoutError(`OpenCode review timed out.${suffix}`, { cause: error });
    if (suffix) {
      const message = error instanceof Error ? error.message : "OpenCode review failed.";
      throw new Error(`${message}${suffix}`, { cause: error });
    }
    throw error;
  } finally {
    eventsController.abort();
    if (stream?.return) await stream.return().catch(() => {});
  }
}

export function validateV2Session(
  session: Pick<SessionInfo, "agent" | "permissions" | "model">,
  agentId: string,
  permissions: readonly PermissionRule[],
  model: ModelRef,
) {
  if (session.agent !== agentId || !isDeepStrictEqual(session.permissions, permissions)) {
    throw new Error("OpenCode 2 did not apply the requested review session policy.");
  }
  if (session.model?.providerID !== model.providerID || session.model.id !== model.id) {
    throw new Error("OpenCode 2 did not apply the requested review model.");
  }
  if (model.variant !== undefined && session.model.variant !== model.variant) {
    throw new Error("OpenCode 2 did not apply the requested reasoning variant.");
  }
}

export function validateAttemptModels(models: readonly ModelRef[], requested: ModelRef) {
  for (const actual of models) {
    if (actual.providerID !== requested.providerID) {
      throw new Error(`OpenCode used an unexpected provider: ${actual.providerID}.`);
    }
    if (actual.id !== requested.id) {
      throw new Error(`OpenCode used an unexpected model: ${actual.id}.`);
    }
    // Assistant messages may omit the variant even when the session confirmed it.
    if (
      requested.variant !== undefined &&
      actual.variant !== undefined &&
      actual.variant !== requested.variant
    ) {
      throw new Error(`OpenCode used an unexpected reasoning variant: ${actual.variant}.`);
    }
  }
}

function hasReadOnlyAgentPermissions(
  permissions: readonly { action: string; resource: string; effect: string }[],
) {
  const deny = permissions
    .map((rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "deny")
    .lastIndexOf(true);
  return (
    deny >= 0 &&
    permissions
      .slice(deny + 1)
      .every(
        (rule) =>
          rule.effect === "deny" ||
          (rule.effect === "allow" &&
            rule.resource === "*" &&
            ["read", "glob", "grep"].includes(rule.action)),
      )
  );
}

/** Handle the session's events until it succeeds. Throws if it fails or the stream ends. */
async function nextV2Success(
  iterator: AsyncIterator<V2Event>,
  client: OpenCodeClient,
  sessionID: string,
  signal: AbortSignal,
  onProgress: ReviewOptions["onProgress"],
  onTelemetry: ReviewExecutorOptions["onTelemetry"],
): Promise<void> {
  while (true) {
    const event = await iterator.next();
    if (event.done) {
      signal.throwIfAborted();
      throw new Error("OpenCode 2 event stream ended before the review completed.");
    }
    const value = event.value;
    if (value.type === "server.connected") continue;
    if (value.type === "form.created") {
      if (value.data.form.sessionID === sessionID) {
        await client.session.form.cancel(
          { sessionID, formID: value.data.form.id, message: "DiffOwl review depth policy" },
          { signal },
        );
      }
      continue;
    }
    if (!("sessionID" in value.data) || value.data.sessionID !== sessionID) continue;
    if (value.type === "permission.asked") {
      await client.permission.reply(
        {
          sessionID,
          requestID: value.data.id,
          decision: "reject",
          message: "DiffOwl review depth policy",
        },
        { signal },
      );
    } else if (value.type === "session.tool.called") {
      onTelemetry?.({ type: "phase", phase: "tool-activity" });
      onTelemetry?.({ type: "activity", activity: "tool" });
      onProgress?.({ type: "tool", tool: value.data.id, status: "called", message: value.data.id });
    } else if (value.type === "session.text.delta" || value.type === "session.reasoning.delta") {
      onTelemetry?.({ type: "phase", phase: "provider-work" });
      onTelemetry?.({ type: "activity", activity: "provider" });
      if (value.type === "session.text.delta") {
        onProgress?.({
          type: "output",
          message: "Receiving OpenCode review.",
          characters: value.data.delta.length,
        });
      }
    } else if (value.type === "session.execution.succeeded") {
      return;
    } else if (value.type === "session.execution.failed") {
      throw new Error(`OpenCode session failed: ${value.data.error.message}`);
    } else if (value.type === "session.execution.interrupted") {
      throw new Error(`OpenCode session interrupted: ${value.data.reason}`);
    }
  }
}

// The event stream reports completion. OpenCode's blocking wait endpoint would hold one request
// open for the whole review, and the HTTP client ends a request without headers after five minutes.
async function waitForV2Attempt(
  client: OpenCodeClient,
  sessionID: string,
  promptID: string,
  signal: AbortSignal,
  nextSuccess: () => Promise<void>,
) {
  while (true) {
    const attempt = inspectV2Attempt(await readV2Messages(client, sessionID, signal), promptID);
    if (attempt.kind !== "pending") return attempt;
    // The stream buffers events, so a success during the read above is not missed.
    await nextSuccess();
  }
}

async function readV2Messages(
  client: OpenCodeClient,
  sessionID: string,
  signal: AbortSignal,
): Promise<SessionMessageInfo[]> {
  const messages: SessionMessageInfo[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const input: Parameters<typeof client.message.list>[0] = cursor
      ? { sessionID, limit: 100, cursor }
      : { sessionID, order: "asc", limit: 100 };
    const page = await client.message.list(input, { signal });
    if (page.data.length === 0) break;
    messages.push(...page.data);
    cursor = page.cursor.next ?? undefined;
    if (cursor && cursors.has(cursor))
      throw new Error("OpenCode 2 returned a repeated message cursor.");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return messages;
}

export function inspectV2Attempt(messages: readonly SessionMessageInfo[], promptId: string) {
  const start = messages.findIndex((message) => message.type === "user" && message.id === promptId);
  if (start < 0) return { kind: "pending" as const };
  const idle = messages.findIndex(
    (message, index) => index > start && (message.type === "idle" || message.type === "user"),
  );
  const outcome = messages[idle];
  if (outcome?.type !== "idle") return { kind: "pending" as const };
  const assistants = messages
    .slice(start + 1, idle)
    .filter((message) => message.type === "assistant");
  if (outcome.outcome !== "succeeded") {
    const error =
      outcome.outcome === "failed"
        ? assistants.reverse().find((message) => message.error?.message)?.error?.message
        : undefined;
    if (error) return { kind: "failed" as const, outcome: outcome.outcome, error };
    return { kind: "failed" as const, outcome: outcome.outcome };
  }
  const final = assistants.at(-1);
  if (!final || final.error)
    throw new Error("OpenCode 2 completed without a successful assistant response.");
  // An empty successful response is still a candidate for schema repair.
  const text = final.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  const usage = assistants.flatMap((message) =>
    message.tokens ? [{ tokens: message.tokens, cost: message.cost ?? null }] : [],
  );
  const models = assistants.map((message) => message.model);
  return { kind: "completed" as const, text, models, usage };
}

type V2CleanupClient = {
  session: {
    inbox: Pick<OpenCodeClient["session"]["inbox"], "list" | "cancel">;
    interrupt: OpenCodeClient["session"]["interrupt"];
  };
};

export async function stopV2Session(
  client: V2CleanupClient,
  sessionID: string,
): Promise<string | undefined> {
  const failures: string[] = [];
  // Queued prompts can survive an interrupt. Give cleanup and interrupt separate deadlines.
  const inboxSignal = AbortSignal.timeout(5000);
  try {
    const inbox = await client.session.inbox.list({ sessionID }, { signal: inboxSignal });
    const cancelled = await Promise.allSettled(
      inbox.map((item) =>
        client.session.inbox.cancel({ sessionID, inboxID: item.id }, { signal: inboxSignal }),
      ),
    );
    if (cancelled.some((result) => result.status === "rejected")) {
      failures.push(
        inboxSignal.aborted ? "queued prompt cleanup timed out" : "queued prompt cleanup failed",
      );
    }
  } catch {
    failures.push(
      inboxSignal.aborted ? "queued prompt cleanup timed out" : "queued prompt cleanup failed",
    );
  }
  const interruptSignal = AbortSignal.timeout(5000);
  try {
    await client.session.interrupt({ sessionID }, { signal: interruptSignal });
  } catch {
    failures.push(
      interruptSignal.aborted ? "session interruption timed out" : "session interruption failed",
    );
  }
  return failures.length
    ? `OpenCode may still be running this review. ${failures.join(". ")}.`
    : undefined;
}

export async function releaseV2Directory(
  directory: string,
  port: number,
  server: V2Server,
): Promise<void> {
  const client = await createV2Client(port, server);
  const target = await realpath(directory);
  const signal = AbortSignal.timeout(5000);
  const locations = await client.debug.location.list({ signal });
  if (!locations.some((location) => location.directory === target)) return;
  await client.debug.location.evict({ location: { directory: target } }, { signal });
  const remaining = await client.debug.location.list({ signal });
  if (remaining.some((location) => location.directory === target)) {
    throw new Error("OpenCode 2 did not release the review directory.");
  }
}
