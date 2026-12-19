import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DiffOwlConfigSchema } from "../config.js";
import { ReviewCancelledError } from "../review/errors.js";
import { createSingleReviewAssignment } from "../review/provenance.js";
import { runReview } from "./client.js";
import { createOpenCodeReviewExecutor } from "./executor.js";
import type { OpenCodePayloadInput } from "./wire.js";

type SendEvent = (payload: OpenCodePayloadInput) => void;

const assignment = createSingleReviewAssignment(
  {
    backend: "opencode",
    requestedModel: "provider/model-1",
    source: { backend: "command", model: "command" },
  },
  { kind: "backend-default" },
);

afterEach(() => vi.restoreAllMocks());

describe("OpenCode review deadline", () => {
  it.each([false, true])("performs the final read with user cancellation = %s", async (cancel) => {
    const deadline = new AbortController();
    const user = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 30_000 ? deadline.signal : timeout(ms),
    );
    let messageReads = 0;
    const fixture = await startServer({
      onPrompt: (response) => {
        json(response, true);
        setImmediate(() => deadline.abort());
      },
      onMessages: (response, promptId) => {
        messageReads += 1;
        if (cancel) user.abort();
        json(response, [
          {
            info: { role: "assistant", id: "message", parentID: promptId, finish: "stop" },
            parts: [{ type: "text", text: 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}' }],
          },
        ]);
      },
    });
    try {
      const config = DiffOwlConfigSchema.parse({
        server: { port: fixture.port, auto_start: false },
        timeout: 30,
      });
      const executor = createOpenCodeReviewExecutor(assignment, {
        ensureServer: async () => `http://127.0.0.1:${fixture.port}`,
        isServerRunning: async () => true,
        runReview,
        releaseDirectory: async () => {},
      });
      const execution = executor.execute({
        review: {
          target: { kind: "staged" },
          directory: "/repo",
          config,
          depth: "default",
          signal: user.signal,
        },
      });
      if (cancel) await expect(execution).rejects.toBeInstanceOf(ReviewCancelledError);
      else expect((await execution).review.report.summary).toBe("ok");
      expect(messageReads).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  it.each([
    { retry: false, cancel: false },
    { retry: false, cancel: true },
    { retry: true, cancel: false },
    { retry: true, cancel: true },
  ])(
    "handles an in-flight prompt with retry=$retry and cancellation=$cancel",
    async ({ retry, cancel }) => {
      const deadline = new AbortController();
      const user = new AbortController();
      let prompts = 0;
      let aborts = 0;
      let messageReads = 0;
      const fixture = await startServer({
        onPrompt: (response, sendEvent, promptId) => {
          prompts += 1;
          if (retry && prompts === 1) {
            response.writeHead(204).end();
            setImmediate(() => sendInvalidReview(sendEvent, promptId));
            return;
          }
          // Leave the request pending until the caller interrupts it.
          setImmediate(() => (cancel ? user : deadline).abort());
        },
        onAbort: () => (aborts += 1),
        onMessages: (response, promptId) => {
          messageReads += 1;
          json(response, [
            {
              info: { role: "assistant", id: "final-message", parentID: promptId, finish: "stop" },
              parts: [{ type: "text", text: 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}' }],
            },
          ]);
        },
      });
      try {
        const config = DiffOwlConfigSchema.parse({ server: { port: fixture.port }, timeout: 30 });
        const result = runReview(
          {
            target: { kind: "staged" },
            directory: "/repo",
            config,
            depth: "default",
            signal: user.signal,
          },
          "provider/model-1",
          { kind: "backend-default" },
          deadline.signal,
        );
        if (cancel) await expect(result).rejects.toBeInstanceOf(ReviewCancelledError);
        else expect((await result).report.summary).toBe("ok");
        await fixture.eventClosed;
        expect({ prompts, aborts, messageReads }).toEqual({
          prompts: retry ? 2 : 1,
          aborts: cancel ? 1 : 0,
          messageReads: cancel ? 0 : 1,
        });
      } finally {
        await fixture.close();
      }
    },
  );
});

describe("OpenCode prompt rejection", () => {
  it.each([
    { retry: false, phase: "prompt-send", status: 400, body: '{"message":"private-token"}' },
    { retry: true, phase: "schema-retry-send", status: 503, body: "private-token" },
  ])(
    "fails promptly and releases the session during $phase",
    async ({ retry, phase, status, body }) => {
      let prompts = 0;
      let aborts = 0;
      let messageReads = 0;
      const fixture = await startServer({
        onPrompt: (response, sendEvent, promptId) => {
          prompts += 1;
          if (retry && prompts === 1) {
            response.writeHead(204).end();
            setImmediate(() => sendInvalidReview(sendEvent, promptId));
            return;
          }
          response.writeHead(status, {
            "Content-Type": body.startsWith("{") ? "application/json" : "text/plain",
          });
          response.end(body);
        },
        onAbort: () => (aborts += 1),
        onMessages: (response) => {
          messageReads += 1;
          json(response, []);
        },
      });
      try {
        const config = DiffOwlConfigSchema.parse({ server: { port: fixture.port }, timeout: 30 });
        const result = runReview(
          { target: { kind: "staged" }, directory: "/repo", config, depth: "default" },
          "provider/model-1",
          { kind: "backend-default" },
          AbortSignal.timeout(1500),
        );
        let failure: unknown;
        try {
          await result;
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(Error);
        expect(failure).toMatchObject({
          message: expect.stringMatching(new RegExp(`phase=${phase}.*HTTP ${status}`)),
        });
        expect(failure).toMatchObject({
          message: expect.stringContaining("Check the OpenCode server and provider configuration"),
        });
        expect(inspect(failure, { depth: 5 })).not.toContain("private-token");
        await fixture.eventClosed;
        expect({ prompts, aborts, messageReads }).toEqual({
          prompts: retry ? 2 : 1,
          aborts: 1,
          messageReads: 0,
        });
      } finally {
        await fixture.close();
      }
    },
  );
});

function sendInvalidReview(sendEvent: SendEvent, promptId: string): void {
  sendEvent({
    type: "message.updated",
    properties: {
      info: {
        role: "assistant",
        sessionID: "session",
        id: "first-message",
        parentID: promptId,
        finish: "stop",
      },
    },
  });
  sendEvent({
    type: "message.part.updated",
    properties: {
      part: {
        type: "text",
        sessionID: "session",
        messageID: "first-message",
        id: "first-part",
        text: 'FINAL_REVIEW_JSON\n{"summary":7,"findings":[]}',
      },
    },
  });
}

async function startServer(options: {
  onPrompt: (response: ServerResponse, sendEvent: SendEvent, promptId: string) => void;
  onAbort?: () => void;
  onMessages: (response: ServerResponse, promptId: string) => void;
}) {
  let eventStream: ServerResponse | undefined;
  let promptId = "";
  let resolveEventClosed!: () => void;
  const eventClosed = new Promise<void>((resolve) => (resolveEventClosed = resolve));
  const sendEvent: SendEvent = (payload) =>
    eventStream?.write(`data: ${JSON.stringify({ payload })}\n\n`);
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/global/event") {
      eventStream = response;
      response.on("close", resolveEventClosed);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(": connected\n\n");
    } else if (path === "/session") {
      json(response, { id: "session" });
    } else if (path === "/experimental/tool/ids") {
      json(response, []);
    } else if (path === "/session/session/prompt_async") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => (body += chunk));
      request.on("end", () => {
        promptId = z.object({ messageID: z.string() }).parse(JSON.parse(body)).messageID;
        options.onPrompt(response, sendEvent, promptId);
      });
    } else if (path === "/session/session/abort") {
      options.onAbort?.();
      json(response, true);
    } else if (path === "/session/session/message") {
      options.onMessages(response, promptId);
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = z.object({ port: z.number().int().positive() }).parse(server.address());
  return {
    port: address.port,
    eventClosed,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type TestResponse =
  | boolean
  | { id: string }
  | Array<{
      info: { role: "assistant"; id: string; parentID: string; finish: "stop" };
      parts: Array<{ type: "text"; text: string }>;
    }>;

function json(response: ServerResponse, body: TestResponse): void {
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}
