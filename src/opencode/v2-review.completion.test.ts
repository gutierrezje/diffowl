import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import type { SessionMessageInfo } from "@opencode/client";
import { afterEach, expect, it } from "vitest";
import { Agent } from "undici";
import { z } from "zod";
import { DiffOwlConfigSchema } from "../config.js";
import { ReviewTimeoutError } from "../review/errors.js";
import { createReviewExecutionTelemetry } from "../review/execution-telemetry.js";
import { createSelectedReviewExecutor } from "../review/executor.js";
import { REVIEW_AGENT_PROMPT } from "../review/prompt.js";
import { runReviewPipeline } from "../review/run.js";
import type { ReviewExecutorOptions } from "../review/types.js";
import { codeFile, makeDeps, makeSnapshot, skipInput } from "../review/run.test-support.js";
import { assignment, json } from "./client.test-support.js";
import { createVerifiedTransport } from "./connection.js";
import { createOpenCodeReviewExecutor } from "./executor.js";
import { runOpenCodeReview } from "./review.js";
import type { V2Server } from "./server.js";
import { runV2Review } from "./v2-review.js";
import { REVIEW_AGENT_ID, reviewPermissions } from "./v2-server.js";

const HEADERS_TIMEOUT_MS = 1000;
const model = { providerID: "provider", id: "model-1" };
const document = (summary: string) =>
  `FINAL_REVIEW_JSON\n${JSON.stringify({ summary, findings: [] })}`;

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

it("keeps a review running past the HTTP header limit", async () => {
  const session = await startV2Session({
    onPrompt: async (_attempt, { finish }) => {
      await delay(HEADERS_TIMEOUT_MS * 3);
      finish(document("slow"));
    },
  });

  await expect(session.review()).resolves.toMatchObject({ report: { summary: "slow" } });
});

it("does not finish a schema repair on the first attempt's success", async () => {
  const session = await startV2Session({
    onPrompt: async (attempt, { finish, sendSucceeded }) => {
      if (attempt === 1) return finish("no document");
      sendSucceeded();
      await delay(100);
      finish(document("repaired"));
    },
  });

  await expect(session.review()).resolves.toMatchObject({ report: { summary: "repaired" } });
});

it("finishes when the session succeeds while its messages are being read", async () => {
  const session = await startV2Session({
    onPrompt: () => {},
    // The response still holds the messages from before the session finished.
    beforeMessages: async ({ finish }) => {
      finish(document("during read"));
      await delay(100);
    },
  });

  await expect(session.review()).resolves.toMatchObject({ report: { summary: "during read" } });
});

it.each([
  ["session.reasoning.delta", { delta: "thinking" }, "provider work"],
  ["session.text.delta", { delta: "writing" }, "provider work"],
  ["session.tool.called", { id: "call" }, "tool activity"],
])("reports recent activity when a review times out after %s", async (type, data, phase) => {
  const message = await timeOutReview(({ send }) => send(type, "session", data));

  expect(message).toMatch(
    new RegExp(`Active phase: ${phase}; last provider activity was \\S+ ago\\.$`),
  );
});

it("reports no activity when only another session was active before the timeout", async () => {
  const message = await timeOutReview(({ send }) =>
    send("session.reasoning.delta", "other", { delta: "thinking" }),
  );

  expect(message).toContain("Active phase: turn start; no provider activity was observed");
});

it("records each validation and stops the provider clock when the review is accepted", async () => {
  const telemetry = createReviewExecutionTelemetry();
  const session = await startV2Session({
    onPrompt: (attempt, { finish }) => finish(attempt === 1 ? "no document" : document("repaired")),
  });

  await session.review(telemetry.record);

  expect(telemetry.snapshot()).toMatchObject({
    validation: { attempts: 2, repairs: 1 },
    provider: { window: { kind: "closed" } },
  });
});

it("stops the provider clock before interrupting a failed session", async () => {
  const telemetry = createReviewExecutionTelemetry();
  const windows: string[] = [];
  const session = await startV2Session({
    onPrompt: (_attempt, { send }) => {
      send("session.text.delta", "session", { delta: "writing" });
      send("session.execution.interrupted", "session", { reason: "stopped" });
    },
    onInterrupt: () => windows.push(telemetry.snapshot().provider.window.kind),
  });

  await expect(session.review(telemetry.record)).rejects.toThrow("interrupted: stopped");

  expect(windows).toEqual(["closed"]);
});

/** Runs a review that never finishes through the pipeline, and returns the message users see. */
async function timeOutReview(whileRunning: (turn: Turn) => void): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const { server } = await startV2Session({
    onPrompt: (_attempt, turn) => {
      timer = setInterval(() => whileRunning(turn), 50);
    },
  });
  const executor = createOpenCodeReviewExecutor(assignment, {
    prepareServer: async () => server,
    runReview: runOpenCodeReview,
    releaseDirectory: async () => {},
  });
  const config = DiffOwlConfigSchema.parse({
    server: { port: server.port, auto_start: false },
    timeout: 2,
  });
  try {
    const review = runReviewPipeline(
      skipInput(createSelectedReviewExecutor(assignment, executor), { config }),
      makeDeps(makeSnapshot([codeFile()])),
    );
    const error = await review.then(
      () => undefined,
      (cause) => cause,
    );
    if (!(error instanceof ReviewTimeoutError)) throw new Error("Expected a timeout");
    return error.message;
  } finally {
    clearInterval(timer);
  }
}

type Turn = {
  /** Store the answer and the idle record, then report success, as OpenCode does. */
  finish: (answer: string) => void;
  sendSucceeded: () => void;
  send: (type: string, sessionID: string, data?: Record<string, string>) => void;
};

async function startV2Session(options: {
  onPrompt: (attempt: number, turn: Turn) => void | Promise<void>;
  /** Runs once, after a message response is prepared and before it is sent. */
  beforeMessages?: (turn: Turn) => Promise<void>;
  onInterrupt?: () => void;
}) {
  const messages: SessionMessageInfo[] = [];
  const waiting: ServerResponse[] = [];
  const permissions = reviewPermissions("default");
  let { beforeMessages } = options;
  let events: ServerResponse | undefined;
  let attempt = 0;
  const send = (type: string, sessionID?: string, data?: Record<string, string>) =>
    events?.write(`data: ${JSON.stringify({ type, data: { ...data, sessionID } })}\n\n`);
  const turn: Turn = {
    send,
    sendSucceeded: () => send("session.execution.succeeded", "session"),
    finish: (answer) => {
      messages.push(
        {
          type: "assistant",
          id: `answer-${attempt}`,
          agent: REVIEW_AGENT_ID,
          model,
          content: [{ type: "text", text: answer }],
          time: { created: 1 },
        },
        { type: "idle", id: `idle-${attempt}`, time: { created: 2 }, outcome: "succeeded" },
      );
      turn.sendSucceeded();
      for (const response of waiting.splice(0)) response.writeHead(204).end();
    },
  };
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    if (pathname === "/api/agent") {
      const agent = { id: REVIEW_AGENT_ID, mode: "primary", system: REVIEW_AGENT_PROMPT };
      json(response, { data: [{ ...agent, permissions }] });
    } else if (pathname === "/api/session") {
      json(response, { data: { id: "session", agent: REVIEW_AGENT_ID, permissions, model } });
    } else if (pathname === "/api/event") {
      events = response.writeHead(200, { "Content-Type": "text/event-stream" });
      send("server.connected");
    } else if (pathname === "/api/session/session/prompt") {
      const prompt = z.object({ text: z.string() }).parse(JSON.parse(await text(request)));
      const id = `prompt-${++attempt}`;
      messages.push({ type: "user", id, text: prompt.text, time: { created: 0 } });
      json(response, { data: { id } });
      await options.onPrompt(attempt, turn);
    } else if (pathname === "/api/session/session/message") {
      const body = { data: [...messages], cursor: {} };
      const hook = beforeMessages;
      beforeMessages = undefined;
      await hook?.(turn);
      json(response, body);
    } else if (pathname === "/api/experimental/session/session/wait") {
      // OpenCode sends no headers until the session is idle.
      if (messages.at(-1)?.type === "idle") response.writeHead(204).end();
      else waiting.push(response);
    } else if (pathname === "/api/session/session/inbox") {
      json(response, { data: [] });
    } else if (pathname === "/api/session/session/interrupt") {
      options.onInterrupt?.();
      json(response, { interrupted: true });
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  const { port } = z.object({ port: z.number() }).parse(server.address());
  const agent: Pick<NonNullable<RequestInit["dispatcher"]>, "dispatch"> = new Agent({
    headersTimeout: HEADERS_TIMEOUT_MS,
  });
  // SAFETY: The concrete Agent above implements the full Undici dispatcher.
  const dispatcher = agent as NonNullable<RequestInit["dispatcher"]>;
  const v2Server: V2Server = {
    healthy: true,
    protocol: "v2",
    version: "2.7.0",
    port,
    listenerPid: process.pid,
    authenticated: false,
    transport: {
      ...createVerifiedTransport(port, async () => true),
      dispatcher,
      fetch: (input, init) => fetch(input, { ...init, dispatcher }),
    },
  };
  return {
    server: v2Server,
    review: (onTelemetry?: ReviewExecutorOptions["onTelemetry"]) =>
      runV2Review(
        {
          target: { kind: "staged" },
          directory: "/repo",
          config: DiffOwlConfigSchema.parse({ server: { port, auto_start: false } }),
          depth: "default",
        },
        "provider/model-1",
        { kind: "backend-default" },
        v2Server,
        AbortSignal.timeout(8000),
        undefined,
        onTelemetry,
      ),
  };
}
