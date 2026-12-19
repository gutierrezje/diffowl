import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createSingleReviewAssignment } from "../review/provenance.js";
import { createOpenCodeReviewExecutor } from "./executor.js";
import { DiffOwlConfigSchema } from "../config.js";
import { extractSessionMessageResult, runReview } from "./client.js";
import type { BoundaryValue, OpenCodePayloadInput } from "./wire.js";

const invalid = 'FINAL_REVIEW_JSON\n{"summary":7,"findings":[]}';
const valid = (summary: string) =>
  "FINAL_REVIEW_JSON\n" + JSON.stringify({ summary, findings: [] });
const tokens = (id: string) => ({
  input: id === "A" ? 1 : id === "B" ? 2 : id === "C" ? 3 : 99,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
});

function user(id: string) {
  return { info: { role: "user", id }, parts: [] };
}

function assistant(id: string, parentID: string, text: string) {
  const info = {
    role: "assistant",
    id,
    parentID,
    finish: "stop",
    providerID: "fixture",
    modelID: id,
    tokens: tokens(id),
    cost: 0,
  };
  if (text === "error") {
    return { info: { ...info, error: { data: { message: "fixture failure" } } }, parts: [] };
  }
  return {
    info,
    parts: [{ type: "text", text }],
  };
}

describe("OpenCode v1 reply ownership", () => {
  it.each(
    (["none", "valid", "error"] as const).flatMap((prior) =>
      (["pending", "repeat", "space", "valid", "error"] as const).map((repair) => ({
        prior,
        repair,
      })),
    ),
  )("selects only the active prompt for prior=$prior and repair=$repair", ({ prior, repair }) => {
    const data = [
      user("u1"),
      ...(prior === "none"
        ? []
        : [assistant("older", "u1", prior === "valid" ? valid("OLD") : "error")]),
      assistant("A", "u1", invalid),
      user("u2"),
      ...(repair === "pending"
        ? []
        : [
            assistant(
              "B",
              "u2",
              { repeat: invalid, space: invalid + " ", valid: valid("CURRENT"), error: "error" }[
                repair
              ],
            ),
          ]),
    ];
    const result = extractSessionMessageResult({ data }, { promptId: "u2" });
    if (repair === "pending") expect(result).toEqual({ kind: "empty" });
    else if (repair === "error") {
      expect(result).toMatchObject({
        kind: "review-error",
        messageId: "B",
        error: new Error("OpenCode session failed: fixture failure"),
      });
    } else {
      expect(result).toMatchObject({
        kind: "text",
        messageId: "B",
        model: "fixture/B",
        text: { repeat: invalid, space: invalid + " ", valid: valid("CURRENT") }[repair],
      });
    }
  });

  it("refuses ambiguous or explicitly unrelated messages even if they are newest", () => {
    const data = [
      user("u2"),
      assistant("current", "u2", valid("CURRENT")),
      {
        info: { role: "assistant", id: "unknown" },
        parts: [{ type: "text", text: valid("UNKNOWN") }],
      },
      assistant("late", "u1", "error"),
    ];
    expect(extractSessionMessageResult({ data }, { promptId: "u2" })).toMatchObject({
      kind: "text",
      messageId: "current",
      model: "fixture/current",
      text: valid("CURRENT"),
    });
    expect(extractSessionMessageResult({ data: [data[0], data[2]] }, { promptId: "u2" })).toEqual({
      kind: "empty",
    });
    expect(
      extractSessionMessageResult(
        {
          data: [
            {
              info: { role: "assistant", parentID: "u2" },
              parts: [{ type: "text", text: valid("NO ID") }],
            },
          ],
        },
        { promptId: "u2" },
      ),
    ).toEqual({ kind: "empty" });
  });
});

describe("OpenCode v1 retry transport", () => {
  it.each(["repeat", "space", "pending", "older-pending", "older-repeat", "valid"] as const)(
    "uses the correct reply for %s",
    async (variant) => {
      const deadline = new AbortController();
      const fixture = await startFixture(variant, deadline);
      const timer = setTimeout(() => deadline.abort(), 6000);
      try {
        const config = DiffOwlConfigSchema.parse({
          server: { port: fixture.port, auto_start: false },
          timeout: 20,
        });
        const result = runReview(
          { target: { kind: "staged" }, directory: "/repo", config, depth: "default" },
          "provider/model-1",
          { kind: "backend-default" },
          deadline.signal,
        );
        if (variant.endsWith("pending")) {
          await expect(result).rejects.toThrow("Review timed out");
          expect(fixture.prompts).toHaveLength(2);
        } else {
          const review = await result;
          expect(review.report.summary).toBe(variant === "valid" ? "CURRENT_PROMPT" : "REPAIRED");
          expect(review.effectiveModel).toBe(variant === "valid" ? "fixture/B" : "fixture/C");
          expect(review.usage?.tokens.input).toBe(variant === "valid" ? 3 : 6);
          expect(fixture.prompts).toHaveLength(variant === "valid" ? 2 : 3);
        }
        expect(fixture.prompts.every((id) => id.startsWith("msg_"))).toBe(true);
        expect(new Set(fixture.prompts).size).toBe(fixture.prompts.length);
      } finally {
        clearTimeout(timer);
        await fixture.close();
      }
    },
    8000,
  );

  it.each(["session-error", "quota"] as const)(
    "preserves an initial unscoped %s failure",
    async (failure) => {
      const deadline = new AbortController();
      const fixture = await startFixture(`first-${failure}`, deadline);
      try {
        const config = DiffOwlConfigSchema.parse({ server: { port: fixture.port }, timeout: 5 });
        await expect(
          runReview(
            { target: { kind: "staged" }, directory: "/repo", config, depth: "default" },
            "provider/model-1",
            { kind: "backend-default" },
            deadline.signal,
          ),
        ).rejects.toThrow(
          failure === "quota" ? "Provider quota or rate limit reached" : "fixture failure",
        );
        expect(fixture.prompts).toHaveLength(1);
      } finally {
        await fixture.close();
      }
    },
    7000,
  );

  it.each([
    "late-events",
    "delayed-poll",
    "late-idle",
    "stale-usage",
    "polled-completion",
    "idle-before-text",
    "idle-before-metadata",
    "status-idle",
    "tool-step",
    "old-poll",
    "missing-usage",
    "final-usage",
    "partial-idle",
    "tool-document",
    "late-tool-finish",
    "initial-idle",
    "initial-history-error",
    "late-estimate",
    "stored-tool",
    "retry-error",
    "retry-quota",
  ] as const)(
    "reconciles retry events for %s",
    async (variant) => {
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 6000);
      const fixture = await startFixture(variant, deadline);
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const timerSpy = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => (ms === 20_000 ? deadline.signal : timeout(ms)));
      try {
        const config = DiffOwlConfigSchema.parse({ server: { port: fixture.port }, timeout: 20 });
        const executor = createOpenCodeReviewExecutor(
          createSingleReviewAssignment(
            {
              backend: "opencode",
              requestedModel: "provider/model-1",
              source: { backend: "command", model: "command" },
            },
            { kind: "backend-default" },
          ),
          {
            runReview,
            ensureServer: async () => "http://localhost",
            isServerRunning: async () => true,
            releaseDirectory: async () => {},
          },
        );
        const result = executor.execute({
          review: {
            target: { kind: "staged" },
            directory: "/repo",
            config,
            depth: "default",
            onProgress: (event) => {
              if (event.type === "tool") fixture.releaseRetry();
            },
          },
        });
        const repaired = [
          "polled-completion",
          "idle-before-text",
          "idle-before-metadata",
          "status-idle",
        ].includes(variant);
        if (variant === "retry-error" || variant === "retry-quota") {
          await expect(result).rejects.toThrow(
            variant === "retry-error"
              ? /timed out.*fixture failure/
              : /timed out.*rate limit reached/,
          );
        } else {
          const { review, effectiveModel } = await result;
          expect(review.report.summary).toBe(repaired ? "REPAIRED" : "CURRENT_PROMPT");
          expect(effectiveModel).toBe(repaired ? "fixture/C" : "fixture/B");
          if (variant === "stale-usage" || variant === "old-poll" || variant === "missing-usage")
            expect(review.usage?.tokens.input).toBe(3);
          if (variant === "final-usage" || variant === "late-estimate")
            expect(review.usage?.tokens.input).toBe(5);
        }
        expect(fixture.prompts).toHaveLength(repaired ? 3 : 2);
      } finally {
        timerSpy.mockRestore();
        clearTimeout(timer);
        await fixture.close();
      }
    },
    8000,
  );

  it.each(["completed-invalid", "exhausted", "owned-error"] as const)(
    "handles an owned retry response for %s",
    async (variant) => {
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 6000);
      const fixture = await startFixture(variant, deadline);
      try {
        const config = DiffOwlConfigSchema.parse({ server: { port: fixture.port }, timeout: 20 });
        const result = runReview(
          { target: { kind: "staged" }, directory: "/repo", config, depth: "default" },
          "provider/model-1",
          { kind: "backend-default" },
          deadline.signal,
        );
        if (variant === "completed-invalid") expect((await result).report.summary).toBe("REPAIRED");
        else
          await expect(result).rejects.toThrow(
            variant === "exhausted" ? "after 3 attempts" : "fixture failure",
          );
        expect(fixture.prompts).toHaveLength(variant === "owned-error" ? 2 : 3);
      } finally {
        clearTimeout(timer);
        await fixture.close();
      }
    },
    8000,
  );
});

async function startFixture(variant: string, deadline: AbortController) {
  let stream: ServerResponse | undefined;
  const prompts: string[] = [];
  let retryReads = 0;
  let releaseRetry = () => {};
  let pendingPrompt: ServerResponse | undefined;
  let oldPoll: ServerResponse | undefined;
  const delayFirstPoll = ["old-poll", "missing-usage", "final-usage"].includes(variant);
  const json = (response: ServerResponse, value: BoundaryValue) => {
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
  };
  const emitPayload = (payload: OpenCodePayloadInput) =>
    stream?.write(`data: ${JSON.stringify({ payload })}\n\n`);
  const emit = (id: string, parentID: string, text: string) => {
    const base = {
      id,
      role: "assistant",
      sessionID: "session",
      parentID,
      providerID: "fixture",
      modelID: id,
      time: { created: 3 },
    };
    const info =
      variant === "missing-usage" && id === "A" ? base : { ...base, tokens: tokens(id), cost: 0 };
    for (const payload of [
      { type: "message.updated", properties: { info } },
      {
        type: "message.part.updated",
        properties: {
          part: { type: "text", sessionID: "session", messageID: id, id: id + "-part", text },
        },
      },
    ]) {
      emitPayload(payload);
    }
    if (text.startsWith("FINAL_REVIEW_JSON"))
      emitPayload({ type: "message.updated", properties: { info: { ...base, finish: "stop" } } });
  };
  const emitFailure = (failure: "session-error" | "quota") =>
    emitPayload(
      failure === "session-error"
        ? {
            type: "session.error",
            properties: { sessionID: "session", error: { message: "fixture failure" } },
          }
        : {
            type: "session.status",
            properties: {
              sessionID: "session",
              status: { type: "retry", message: "rate limit reached" },
            },
          },
    );
  // Deliver the response only after the client has read all preceding stream events.
  const afterStream = (release: () => void) => {
    releaseRetry = () => {
      releaseRetry = () => {};
      release();
    };
    emitPayload({
      type: "message.part.updated",
      properties: {
        part: {
          type: "tool",
          sessionID: "session",
          tool: "read",
          state: { status: "completed", title: "barrier" },
        },
      },
    });
  };
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/global/event") {
      stream = response;
      response.writeHead(200, { "Content-Type": "text/event-stream" }).write(": connected\n\n");
    } else if (path === "/session") json(response, { id: "session" });
    else if (path === "/experimental/tool/ids") json(response, []);
    else if (path === "/session/session/prompt_async") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => (body += chunk));
      request.on("end", () => {
        const payload = z.object({ messageID: z.string().optional() }).parse(JSON.parse(body));
        const id = payload.messageID ?? `unidentified-${prompts.length + 1}`;
        prompts.push(id);
        if (variant === "initial-history-error" && prompts.length === 1) {
          response.writeHead(204).end();
          emit("A", id, "missing marker");
          emitPayload({
            type: "message.updated",
            properties: {
              info: {
                role: "assistant",
                id: "A",
                parentID: id,
                sessionID: "session",
                finish: "stop",
                time: { created: 3, completed: 4 },
              },
            },
          });
          emitPayload({ type: "session.idle", properties: { sessionID: "session" } });
          return;
        }
        if (variant === "initial-idle" && prompts.length === 1) {
          response.writeHead(204).end();
          emitPayload({ type: "session.idle", properties: { sessionID: "session" } });
          return;
        }
        if (
          (variant === "initial-idle" || variant === "initial-history-error") &&
          prompts.length === 2
        ) {
          response.writeHead(204).end();
          emit("B", id, valid("CURRENT_PROMPT"));
          return;
        }
        if (variant === "late-tool-finish" && prompts.length === 2) {
          response.writeHead(204).end();
          const info = {
            role: "assistant",
            sessionID: "session",
            parentID: id,
            id: "tool",
            time: { created: 1 },
          };
          emitPayload({ type: "message.updated", properties: { info } });
          emitPayload({
            type: "message.part.updated",
            properties: {
              part: {
                sessionID: "session",
                messageID: "tool",
                id: "p",
                type: "text",
                text: valid("TOOL"),
              },
            },
          });
          emitPayload({
            type: "message.updated",
            properties: {
              info: { ...info, finish: "tool-calls", time: { created: 1, completed: 2 } },
            },
          });
          emit("B", id, valid("CURRENT_PROMPT"));
          return;
        }
        if (variant === "late-events" && prompts.length === 2) {
          emit("late", prompts[0] ?? "first", valid("OLD"));
          emitPayload({
            type: "message.updated",
            properties: { info: { role: "assistant", sessionID: "session", id: "unidentified" } },
          });
          emitPayload({
            type: "message.part.updated",
            properties: {
              part: {
                type: "text",
                sessionID: "session",
                messageID: "unidentified",
                id: "part",
                text: valid("UNKNOWN"),
              },
            },
          });
          emitFailure("session-error");
          emitFailure("quota");
          emitPayload({ type: "session.idle", properties: { sessionID: "session" } });
          afterStream(() => {
            response.writeHead(204).end();
            emit("B", id, valid("CURRENT_PROMPT"));
          });
          return;
        }
        if (prompts.length === 2 && (variant === "tool-document" || variant === "partial-idle")) {
          const tool = variant === "tool-document";
          const messageId = tool ? "tool" : "B";
          emitPayload({ type: "session.idle", properties: { sessionID: "session" } });
          emitPayload({
            type: "message.updated",
            properties: {
              info: {
                role: "assistant",
                sessionID: "session",
                id: messageId,
                parentID: id,
                providerID: "fixture",
                modelID: messageId,
                finish: tool ? "tool-calls" : "stop",
                time: { created: 1, completed: 2 },
              },
            },
          });
          emitPayload({
            type: "message.part.updated",
            properties: {
              part: {
                type: "text",
                sessionID: "session",
                messageID: messageId,
                id: "text",
                text: tool ? valid("TOOL") : valid("CURRENT_PROMPT").slice(0, 24),
              },
            },
          });
          response.writeHead(204).end();
          return;
        }
        if ((variant === "late-idle" || variant === "tool-step") && prompts.length === 2) {
          if (variant === "tool-step") {
            emit("tool", id, "I will inspect the diff.");
            emitPayload({
              type: "message.updated",
              properties: {
                info: {
                  role: "assistant",
                  sessionID: "session",
                  id: "tool",
                  parentID: id,
                  finish: "tool-calls",
                  time: { created: 1, completed: 2 },
                },
              },
            });
          } else emit("B", id, "partial response");
          emitPayload({ type: "session.idle", properties: { sessionID: "session" } });
          afterStream(() => {
            response.writeHead(204).end();
            emit("B", id, valid("CURRENT_PROMPT"));
          });
          return;
        }
        if (variant === "delayed-poll" && prompts.length === 2) {
          pendingPrompt = response;
          return;
        }
        response.writeHead(204).end();
        if (delayFirstPoll && prompts.length === 1) return emit("A", id, "partial");
        if (delayFirstPoll && prompts.length === 2 && oldPoll) {
          const old = assistant("A", prompts[0]!, invalid);
          const info = { ...old.info, tokens: tokens("C") };
          const stored =
            variant === "final-usage" ? { ...info, time: { created: 3, completed: 4 } } : info;
          json(oldPoll, [variant === "missing-usage" ? old : { ...old, info: stored }]);
        }
        if (prompts.length === 1 && variant.startsWith("first-")) {
          setImmediate(() => emitFailure(variant === "first-quota" ? "quota" : "session-error"));
        } else if (prompts.length === 1) setImmediate(() => emit("A", id, invalid));
        if (prompts.length === 2 && (variant === "retry-error" || variant === "retry-quota")) {
          emitFailure(variant === "retry-error" ? "session-error" : "quota");
          afterStream(() => deadline.abort());
        }
        if (
          prompts.length === 2 &&
          ["polled-completion", "idle-before-text", "idle-before-metadata", "status-idle"].includes(
            variant,
          )
        ) {
          if (variant === "idle-before-text") {
            emitPayload({
              type: "message.updated",
              properties: {
                info: {
                  role: "assistant",
                  sessionID: "session",
                  id: "B",
                  parentID: id,
                  time: { created: 1 },
                },
              },
            });
          } else if (variant !== "idle-before-metadata") emit("B", id, "unstructured response");
          if (variant === "status-idle") {
            emitPayload({
              type: "session.status",
              properties: { sessionID: "session", status: { type: "idle" } },
            });
          } else emitPayload({ type: "session.idle", properties: { sessionID: "session" } });
        }
        if (prompts.length === 2 && variant === "owned-error") {
          setImmediate(() =>
            emitPayload({
              type: "message.updated",
              properties: {
                info: {
                  role: "assistant",
                  sessionID: "session",
                  id: "B",
                  parentID: id,
                  error: { message: "fixture failure" },
                },
              },
            }),
          );
        }
        if (prompts.length === 2 && variant === "completed-invalid") {
          setImmediate(() => {
            emit("B", id, "unstructured response");
            emitPayload({
              type: "message.updated",
              properties: {
                info: {
                  role: "assistant",
                  sessionID: "session",
                  id: "B",
                  parentID: id,
                  time: { created: 1, completed: 2 },
                },
              },
            });
            emitPayload({ type: "session.idle", properties: { sessionID: "session" } });
          });
        }
        if (prompts.length === 3)
          setImmediate(() => emit("C", id, variant === "exhausted" ? invalid : valid("REPAIRED")));
      });
    } else if (path === "/session/session/message") {
      const retryId = prompts[1];
      if (variant === "initial-history-error") {
        response.writeHead(503).end();
        return;
      }
      if (delayFirstPoll) {
        if (retryId) return json(response, [assistant("B", retryId, valid("CURRENT_PROMPT"))]);
        oldPoll = response;
        emitPayload({
          type: "message.updated",
          properties: {
            info: {
              id: "A",
              role: "assistant",
              sessionID: "session",
              parentID: prompts[0]!,
              finish: "stop",
            },
          },
        });
        emitPayload({
          type: "message.part.updated",
          properties: {
            part: {
              type: "text",
              sessionID: "session",
              messageID: "A",
              id: "A-part",
              text: invalid,
            },
          },
        });
        return;
      }
      if (variant === "initial-idle" && !retryId && prompts[0]) {
        const initial = assistant("A", prompts[0], "missing marker");
        return json(response, [
          { ...initial, info: { ...initial.info, time: { created: 1, completed: 2 } } },
        ]);
      }
      if (!retryId) {
        json(response, []);
        return;
      }
      retryReads += 1;
      if (variant === "late-estimate") {
        const initial = assistant("A", prompts[0]!, invalid);
        if (retryReads === 1)
          return json(response, [
            {
              ...initial,
              info: { ...initial.info, tokens: tokens("C"), time: { created: 1, completed: 2 } },
            },
          ]);
        emitPayload({
          type: "message.updated",
          properties: { info: { ...initial.info, sessionID: "session", time: { created: 1 } } },
        });
        emit("B", retryId, valid("CURRENT_PROMPT"));
        return json(response, []);
      }
      if (variant === "stored-tool" && retryReads === 1) {
        const tool = assistant("tool", retryId, valid("TOOL"));
        return json(response, [
          {
            ...tool,
            info: { ...tool.info, finish: "tool-calls", time: { created: 1, completed: 2 } },
          },
        ]);
      }
      if (["partial-idle", "tool-document", "stored-tool"].includes(variant)) {
        const reply = assistant("B", retryId, valid("CURRENT_PROMPT"));
        return json(response, [
          { ...reply, info: { ...reply.info, time: { created: 3, completed: 4 } } },
        ]);
      }
      if (variant === "retry-error" || variant === "retry-quota") return json(response, []);
      if (
        [
          "polled-completion",
          "idle-before-text",
          "idle-before-metadata",
          "status-idle",
          "completed-invalid",
        ].includes(variant)
      ) {
        const reply = assistant("B", retryId, "unstructured response");
        return json(response, [
          { ...reply, info: { ...reply.info, time: { created: 1, completed: 2 } } },
        ]);
      }
      if (variant === "stale-usage") {
        const reply = assistant("B", retryId, valid("CURRENT_PROMPT"));
        emit("B", retryId, "partial");
        return afterStream(() =>
          json(response, [{ ...reply, info: { ...reply.info, tokens: tokens("A") } }]),
        );
      }
      if (variant === "delayed-poll") {
        json(response, [assistant("old", prompts[0] ?? "first", valid("OLD"))]);
        if (retryReads === 2) {
          pendingPrompt?.writeHead(204).end();
          emit("B", retryId, valid("CURRENT_PROMPT"));
        }
        return;
      }
      const data = [
        user(prompts[0] ?? "first"),
        ...(variant.startsWith("older")
          ? [assistant("old", "unseen-prior", valid("PREVIOUS_PROMPT"))]
          : []),
        assistant("A", prompts[0] ?? "first", invalid),
        user(retryId),
        ...(variant.endsWith("pending")
          ? []
          : [
              assistant(
                "B",
                retryId,
                variant === "valid"
                  ? valid("CURRENT_PROMPT")
                  : invalid + (variant === "space" ? " " : ""),
              ),
            ]),
      ];
      json(response, data);
      if (variant.endsWith("pending") || retryReads >= 2) setImmediate(() => deadline.abort());
    } else if (path === "/session/session/abort") json(response, true);
    else response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = z.object({ port: z.number().positive() }).parse(server.address());
  return {
    port: address.port,
    prompts,
    releaseRetry: () => releaseRetry(),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
