import type { ServerResponse } from "node:http";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiffOwlConfigSchema } from "../config.js";
import { ReviewCancelledError } from "../review/errors.js";
import { createVerifiedTransport } from "./connection.js";
import { runReview } from "./client.js";
import { createOpenCodeReviewExecutor } from "./executor.js";
import { assignment, json, startServer, type SendEvent } from "./client.test-support.js";

afterEach(() => vi.restoreAllMocks());

describe("OpenCode session permissions", () => {
  // Before 1.3.0, OpenCode stored these permissions but still ran plugin tools.
  it.each([
    { server: { version: "1.2.27" }, message: "OpenCode 1.3.0 or later" },
    { server: { version: null }, message: "OpenCode 1.3.0 or later" },
    { server: { ignorePermissions: true }, message: "read-only permissions" },
    // On Windows, the first connection in this file also starts PowerShell, which can take 5 s.
  ])("sends nothing to a server with $server", { timeout: 30_000 }, async ({ server, message }) => {
    const onPrompt = vi.fn((response: ServerResponse) => json(response, true));
    const fixture = await startServer({ onPrompt, onMessages: vi.fn(), ...server });
    try {
      const config = DiffOwlConfigSchema.parse({
        server: { port: fixture.port, auto_start: false },
        timeout: 20,
      });
      await expect(
        createOpenCodeReviewExecutor(assignment).execute({
          review: { target: { kind: "staged" }, directory: "/repo", config, depth: "default" },
        }),
      ).rejects.toThrow(message);
      expect(onPrompt).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });
});

describe("OpenCode review deadline", () => {
  it.each([false, true])("performs the final read with user cancellation = %s", async (cancel) => {
    const deadline = new AbortController();
    const user = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 60_000 ? deadline.signal : timeout(ms),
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
        timeout: 60,
      });
      const executor = createOpenCodeReviewExecutor(assignment);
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
        const config = DiffOwlConfigSchema.parse({ server: { port: fixture.port }, timeout: 60 });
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
          createVerifiedTransport(fixture.port, async () => true),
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
        const config = DiffOwlConfigSchema.parse({ server: { port: fixture.port }, timeout: 60 });
        const result = runReview(
          { target: { kind: "staged" }, directory: "/repo", config, depth: "default" },
          "provider/model-1",
          { kind: "backend-default" },
          AbortSignal.timeout(1500),
          createVerifiedTransport(fixture.port, async () => true),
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
