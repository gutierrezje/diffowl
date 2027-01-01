import {
  Agent,
  JsonlLocalAgentStore,
  readOnlyFs,
  tempFs,
  type Run,
  type SDKAgent,
} from "@cursor/sdk";
import { getEachMessage, sendMessage } from "execa";
import { resolveReviewDocument, SchemaValidationError } from "../review/document.js";
import { aggregateReviewUsage, type ReviewUsage } from "../review/usage.js";
import { resolveCursorModel } from "./models.js";
import { CursorReviewError, cursorFailure } from "./errors.js";
import {
  CURSOR_READ_ONLY_TOOLS,
  CursorCancelSchema,
  CursorStartSchema,
  type CursorMessage,
} from "./protocol.js";

async function main(): Promise<void> {
  const messages = getEachMessage();
  const first = await messages.next();
  const request = CursorStartSchema.parse(first.value);
  let agent: SDKAgent | undefined;
  let activeRun: Run | undefined;
  let cancellation: Promise<void> | undefined;
  let cancelled = false;
  let cancelFailure: Error | undefined;
  const cancelActiveRun = () => {
    // Claim the run before yielding. IPC and teardown must await the same cancellation,
    // even if wait() returns while cancel() is still pending.
    if (activeRun) {
      const run = activeRun;
      activeRun = undefined;
      cancellation = run.cancel();
    }
    return cancellation;
  };
  const cancel = () => {
    cancelled = true;
    return cancelActiveRun();
  };
  const throwIfCancelled = () => {
    if (cancelled) throw cancelFailure ?? new Error("Cursor review cancelled.");
  };
  // Receive cancellation even while create(), send(), or stream() is awaiting the SDK.
  void (async () => {
    for await (const value of messages) {
      CursorCancelSchema.parse(value);
      await cancel();
    }
    await cancel();
  })().catch((error: Error) => {
    cancelFailure = error;
    cancelled = true;
  });

  let result: Extract<CursorMessage, { kind: "result" }> | undefined;
  let failure: Error | undefined;
  const usages: ReviewUsage[] = [];
  let effectiveModel: string | null = null;
  try {
    const { model, warning } = await resolveCursorModel(request.model, request.reasoning);
    if (warning) await sendMessage({ kind: "warning", message: warning });
    const tools = request.files ? CURSOR_READ_ONLY_TOOLS : [];
    const tree: Record<string, string> = {};
    for (const { paths, content } of request.files ?? []) {
      for (const path of paths) tree[`/repo/${path}`] = content;
    }
    throwIfCancelled();
    const session = await Agent.create({
      model,
      tools,
      disallowedTools: ["shell", "mcp", "task"],
      local: {
        cwd: request.storeDirectory,
        fs: readOnlyFs(tempFs(tree)),
        reportedWorkspacePath: "/repo",
        store: new JsonlLocalAgentStore(request.storeDirectory),
        settingSources: [],
        enableAgentRetries: false,
      },
      mcpServers: {},
    });
    agent = session;
    await sendMessage({ kind: "session", id: session.agentId });
    const send = async (prompt: string) => {
      throwIfCancelled();
      activeRun = await session.send(prompt);
      throwIfCancelled();
    };
    let text = "";
    await send(request.prompt);
    await resolveReviewDocument({
      sendRetry: send,
      onValidation: async (outcome, attempt) => {
        await sendMessage({ kind: "validation", outcome, attempt });
      },
      waitForCandidate: async () => {
        throwIfCancelled();
        const run = activeRun;
        if (!run) throw new CursorReviewError("protocol", "Cursor returned no active run.");
        await forwardEvents(run, tools);
        const turn = await run.wait();
        activeRun = undefined;
        throwIfCancelled();
        if (turn.status !== "finished") {
          const failure = cursorFailure(turn.error ?? new Error(`Cursor turn ${turn.status}.`));
          throw new CursorReviewError(failure.category, failure.message);
        }
        if (turn.model?.id) effectiveModel = turn.model.id;
        if (turn.usage)
          usages.push({
            tokens: {
              input: turn.usage.inputTokens,
              output: turn.usage.outputTokens,
              reasoning: turn.usage.reasoningTokens ?? 0,
              cache: { read: turn.usage.cacheReadTokens, write: turn.usage.cacheWriteTokens },
            },
            cost: null,
          });
        text = turn.result ?? "";
        return text;
      },
    });
    result = {
      kind: "result",
      text,
      sessionId: session.agentId,
      effectiveModel,
      usage: aggregateReviewUsage(usages) ?? null,
    };
  } catch (error) {
    const detail = cursorFailure(error);
    failure = new CursorReviewError(
      error instanceof SchemaValidationError ? "validation" : detail.category,
      detail.message,
      { cause: error },
    );
  } finally {
    try {
      try {
        await cancelActiveRun();
      } finally {
        if (agent) await agent[Symbol.asyncDispose]();
      }
    } catch (error) {
      failure ??= new CursorReviewError(
        "teardown",
        `Cursor SDK cleanup failed: ${cursorFailure(error).message}`,
        { cause: error },
      );
    }
  }
  if (failure) throw failure;
  throwIfCancelled();
  if (!result) throw new CursorReviewError("protocol", "Cursor returned no review.");
  await sendMessage(result);
}

async function forwardEvents(run: Run, tools: readonly string[]) {
  for await (const event of run.stream()) {
    switch (event.type) {
      case "tool_call":
        if (!tools.includes(event.name)) {
          throw new CursorReviewError("policy", `Cursor attempted disallowed tool ${event.name}.`);
        }
        await sendMessage({ kind: "tool", name: event.name, status: event.status });
        break;
      case "request":
      case "task":
        throw new CursorReviewError(
          "policy",
          `Cursor attempted unsupported ${event.type} interaction.`,
        );
      case "summary":
      case "thinking":
      case "assistant":
      case "usage":
      case "system":
      case "status":
      case "user":
        await sendMessage({ kind: "activity" });
        break;
      default: {
        const exhaustive: never = event;
        throw new CursorReviewError("protocol", `Unknown SDK event: ${String(exhaustive)}`);
      }
    }
  }
}

// The dedicated worker has no work after disposal. Explicit exit avoids SDK idle
// timers delaying the CLI; the parent still verifies process-tree cleanup.
void main().then(
  () => process.exit(0),
  async (error: Error) => {
    if (process.connected)
      await sendMessage({ kind: "error", ...cursorFailure(error) }).catch(() => undefined);
    process.exit(1);
  },
);
