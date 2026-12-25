import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiffOwlConfigSchema } from "../config.js";
import { SchemaValidationError, SCHEMA_VALIDATION_MAX_ATTEMPTS } from "../review/document.js";
import type { ReviewProgressEvent } from "../review/types.js";
import { extractSessionMessageResult } from "./client.js";
import { createFixtureExecutor, json, startServer, type SendEvent } from "./client.test-support.js";
import type { BoundaryValue } from "./wire.js";

// No test waits this long. A test about the time limit passes its own `deadline`.
const REVIEW_LIMIT_SECONDS = 60;

afterEach(() => vi.restoreAllMocks());

const invalid = 'FINAL_REVIEW_JSON\n{"summary":7,"findings":[]}';
const valid = (summary: string) =>
  "FINAL_REVIEW_JSON\n" + JSON.stringify({ summary, findings: [] });
const failure = { error: { message: "fixture failure" } };
const idle = { type: "session.idle", properties: { sessionID: "session" } };
const sessionError = { type: "session.error", properties: { sessionID: "session", ...failure } };
const quota = {
  type: "session.status",
  properties: { sessionID: "session", status: { type: "retry", message: "rate limit reached" } },
};

function reply(
  parentID: string,
  id: string,
  text: string,
  extra: Record<string, BoundaryValue> = {},
) {
  return {
    info: {
      role: "assistant",
      sessionID: "session",
      parentID,
      id,
      providerID: "fixture",
      modelID: id,
      finish: "stop",
      ...extra,
    },
    parts: [{ type: "text", sessionID: "session", id: "part-" + id, messageID: id, text }],
  };
}

describe("OpenCode v1 reply ownership", () => {
  const unrelated = [
    reply("prior", "A", invalid),
    reply("prior", "late", valid("OLD")),
    reply("prior", "failed", "", failure),
    {
      info: { role: "assistant", id: "unknown" },
      parts: [{ type: "text", text: valid("UNOWNED") }],
    },
    {
      info: { role: "assistant", parentID: "now" },
      parts: [{ type: "text", text: valid("NO ID") }],
    },
  ];

  it.each([
    { name: "pending", active: [], expected: { kind: "empty" } },
    ...[invalid, invalid + " ", valid("CURRENT")].map((text) => ({
      name: text,
      active: [reply("now", "B", text)],
      expected: { kind: "text", messageId: "B", text, model: "fixture/B" },
    })),
    {
      name: "failure",
      active: [reply("now", "B", "", failure)],
      expected: {
        kind: "review-error",
        messageId: "B",
        error: expect.objectContaining({ message: expect.stringContaining("fixture failure") }),
      },
    },
    ...["tool-calls", "unknown"].map((finish) => ({
      name: finish,
      active: [reply("now", "step", valid("TOOL"), { finish })],
      expected: { kind: "intermediate", messageId: "step" },
    })),
  ])("unrelated history cannot change the active reply ($name)", ({ active, expected }) => {
    for (let at = 0; at <= unrelated.length; at++) {
      const data = [...unrelated.slice(0, at), ...active, ...unrelated.slice(at)];
      expect(extractSessionMessageResult({ data }, { promptId: "now" })).toMatchObject(expected);
    }
  });

  it.each([false, true])(
    "keeps the latest owned reply with no text (completed=$0)",
    (completed) => {
      const latest = reply("now", "B", "", {
        finish: "",
        time: completed ? { created: 2, completed: 3 } : { created: 2 },
      });
      latest.parts.length = 0;
      expect(
        extractSessionMessageResult(
          { data: [reply("now", "A", valid("OLD")), latest] },
          { promptId: "now" },
        ),
      ).toMatchObject({ kind: "text", messageId: "B", text: "", completed });
    },
  );
});

type Prompt = (send: SendEvent, parent: string) => void;
const waitForHistory: Prompt = () => {};
const rejectFirst: Prompt = (send, id) => stream(send, reply(id, "A", invalid, usage(1)));
const finish: Prompt = (send, id) => stream(send, reply(id, "C", valid("REPAIRED"), usage(3)));

describe("OpenCode v1 retry transport", () => {
  it.each([false, true])(
    "keeps recovered parts when another part is cleared (previously present=$0)",
    async (present) => {
      let published = false;
      let retries = 0;
      const result = await review(
        [
          () => {},
          (send, id) => {
            retries++;
            finish(send, id);
          },
        ],
        {
          onMessages: (res, id, send) => {
            const recovered = reply(id, "A", valid("RECOVERED"), { finish: "" });
            if (present)
              recovered.parts.push({ ...recovered.parts[0]!, id: "another-part", text: "discard" });
            json(res, [recovered]);
            if (published) return;
            published = true;
            setTimeout(() => {
              send({
                type: "message.part.updated",
                properties: {
                  part: { ...recovered.parts[0], id: "another-part", text: "" },
                },
              });
              send({ type: "message.updated", properties: { info: reply(id, "A", "").info } });
              send(idle);
            }, 25);
          },
        },
      );
      expect(result.review.report.summary).toBe("RECOVERED");
      expect(retries).toBe(0);
    },
  );

  it.each([
    { previous: "OLDER", current: "NEWER" },
    { previous: "SUPERSEDED", current: "CURRENT" },
  ])(
    "uses the latest streamed replacement $current when the message finishes",
    async ({ previous, current }) => {
      const result = await review([
        (send, id) => {
          const original = reply(id, "A", valid(previous), { finish: "" });
          stream(send, original);
          const replacement = reply(id, "A", valid(current), { finish: "" });
          for (const part of replacement.parts)
            send({ type: "message.part.updated", properties: { part } });
          send({
            type: "message.updated",
            properties: { info: reply(id, "A", valid(current)).info },
          });
        },
      ]);
      expect(result.review.report.summary).toBe(current);
    },
  );

  it.each(["intact", "withdrawn", "before metadata", "poll before metadata"])(
    "recovers a missing marker without restoring a withdrawn body (%s)",
    async (scenario) => {
      const marker = "FINAL_REVIEW_JSON\n";
      const body = valid("CURRENT").slice(marker.length);
      let waiting = scenario === "poll before metadata";
      const result = await review(
        [
          (send, id) => {
            const message = reply(id, "A", body, { finish: "" });
            if (scenario.endsWith("before metadata")) {
              send({ type: "message.part.updated", properties: { part: message.parts[0] } });
            } else stream(send, message);
            if (scenario !== "intact") {
              const shortened = reply(id, "A", body.slice(0, 5), { finish: "" });
              send({ type: "message.part.updated", properties: { part: shortened.parts[0] } });
            }
            if (waiting) return;
            send({ type: "message.updated", properties: { info: reply(id, "A", "").info } });
            send(idle);
          },
          finish,
        ],
        {
          onMessages: (res, id, send) => {
            const saved = reply(id, "A", body, { finish: "" });
            saved.parts.unshift({ ...saved.parts[0]!, id: "marker", text: marker });
            json(res, [saved]);
            if (waiting) {
              waiting = false;
              setTimeout(() => {
                send({ type: "message.updated", properties: { info: reply(id, "A", "").info } });
                send(idle);
              }, 25);
            }
          },
        },
      );
      expect(result.review.report.summary).toBe(scenario === "intact" ? "CURRENT" : "REPAIRED");
    },
  );

  it.each([1, 20])(
    "can recover another part after the same draft is cleared %i times",
    async (count) => {
      const result = await review(
        [
          (send, id) => {
            for (let i = 0; i < count; i++) {
              stream(send, reply(id, "A", "draft", { finish: "" }));
              stream(send, reply(id, "A", "", { finish: "" }));
            }
            send({ type: "message.updated", properties: { info: reply(id, "A", "").info } });
            send(idle);
          },
          finish,
        ],
        {
          onMessages: (res, id) => {
            const saved = reply(id, "A", "", { finish: "" });
            saved.parts.push({ ...saved.parts[0]!, id: "answer", text: valid("CURRENT") });
            json(res, [saved]);
          },
        },
      );
      expect(result.review.report.summary).toBe("CURRENT");
    },
  );

  it.each(["before", "during", "before readmission"])(
    "keeps the newer buffered answer across the history read (edit %s)",
    async (timing) => {
      let finishNew: (() => void) | undefined;
      let replace: (() => void) | undefined;
      const result = await review(
        [
          (send, id) => {
            const old = reply(id, "A", "incomplete A", { time: { created: 1 } });
            const newer = reply(id, "B", valid("CURRENT"), { time: { created: 2 } });
            const buffer = (text: string) =>
              send({
                type: "message.part.updated",
                properties: { part: reply(id, "B", text).parts[0] },
              });
            const readmitted = timing === "before readmission";
            if (readmitted) stream(send, reply(id, "B", valid("SUPERSEDED"), { finish: "" }));
            stream(send, old);
            if (!readmitted) buffer(valid("SUPERSEDED"));
            replace = () => {
              buffer(valid("CURRENT"));
              if (readmitted)
                send({
                  type: "message.updated",
                  properties: { info: { ...newer.info, finish: "" } },
                });
            };
            if (timing === "before") replace();
            finishNew = () => send({ type: "message.updated", properties: { info: newer.info } });
            send(idle);
          },
          finish,
        ],
        {
          onMessages: (res, id) => {
            if (!finishNew) return json(res, []);
            const finishReply = finishNew;
            finishNew = undefined;
            const complete = timing !== "before";
            if (complete) replace?.();
            const stale = reply(id, "B", valid("SUPERSEDED"), {
              finish: complete ? "stop" : "",
              time: { created: 2 },
            });
            setTimeout(() => {
              json(res, [stale]);
              setTimeout(finishReply, 25);
            }, 25);
          },
        },
      );
      expect(result.review.report.summary).toBe("CURRENT");
    },
  );

  it("recovers a distinct missing part after late metadata restores a reply", async () => {
    const marker = "FINAL_REVIEW_JSON\n";
    const result = await review(
      [
        (send, id) => {
          stream(send, reply(id, "B", valid("OLD"), { finish: "" }));
          stream(send, reply(id, "B", marker, { finish: "" }));
          stream(send, reply(id, "A", "old", { finish: "", time: { created: 1 } }));
          const restored = reply(id, "B", marker, { time: { created: 2 } });
          send({ type: "message.updated", properties: { info: restored.info } });
          send(idle);
        },
        finish,
      ],
      {
        onMessages: (res, id) => {
          const saved = reply(id, "B", marker, { finish: "", time: { created: 2 } });
          saved.parts.push({
            ...saved.parts[0]!,
            id: "body",
            text: valid("CURRENT").slice(marker.length),
          });
          json(res, [saved]);
        },
      },
    );
    expect(result.review.report.summary).toBe("CURRENT");
  });

  it("keeps a streamed replacement when an unfinished poll repeats the old draft", async () => {
    let sentDraft = false;
    const result = await review(
      [
        (send, id) => {
          stream(send, reply(id, "A", valid("SUPERSEDED"), { finish: "" }));
          stream(send, reply(id, "A", valid("CURRENT"), { finish: "" }));
        },
      ],
      {
        onMessages: (res, id, send) => {
          if (!sentDraft) {
            sentDraft = true;
            return json(res, [reply(id, "A", valid("SUPERSEDED"), { finish: "" })]);
          }
          send({ type: "message.updated", properties: { info: reply(id, "A", "").info } });
          json(res, []);
        },
      },
    );
    expect(result.review.report.summary).toBe("CURRENT");
  });

  it.each(["stream", "history"])("retries when the server clears a draft from %s", async (from) => {
    let clear: (() => void) | undefined;
    const result = await review(
      [
        (send, id) => {
          const cleared = reply(id, "A", "");
          clear = () => {
            clear = undefined;
            send({ type: "message.part.updated", properties: { part: cleared.parts[0] } });
            send({ type: "message.updated", properties: { info: cleared.info } });
            send(idle);
          };
          if (from === "stream") stream(send, reply(id, "A", valid("WITHDRAWN"), { finish: "" }));
        },
        finish,
      ],
      {
        onMessages: (res, id) =>
          json(res, clear ? [reply(id, "A", valid("WITHDRAWN"), { finish: "" })] : []),
        onProgress: (event) => {
          if (event.type === "output") clear?.();
        },
      },
    );
    expect(result.review.report.summary).toBe("REPAIRED");
  });

  it("repairs a finished retry without history, ignoring idle before its finish", async () => {
    let finished = false;
    let retriedEarly = false;
    const result = await review(
      [
        rejectFirst,
        (send, id) => {
          stream(send, reply(id, "B", "missing", { finish: "" }));
          send(idle);
          setTimeout(() => {
            finished = true;
            stream(send, reply(id, "B", "missing marker"));
            send(idle);
          }, 25);
        },
        (send, id) => {
          retriedEarly = !finished;
          finish(send, id);
        },
      ],
      { onMessages: (res) => res.writeHead(503).end() },
    );
    expect(retriedEarly).toBe(false);
    expect(result.review.report.summary).toBe("REPAIRED");
  });

  it("ignores stale answers, unowned failures and idle while waiting for the current reply", async () => {
    let previous = "";
    const result = await review([
      (send, id) => {
        previous = id;
        rejectFirst(send, id);
      },
      (send, id) => {
        stream(send, reply(previous, "late", valid("OLD")));
        stream(send, reply(previous, "failed", "", failure));
        stream(send, reply("", "unknown", valid("UNKNOWN")));
        send(sessionError);
        send(quota);
        stream(send, reply(id, "B", "partial", { finish: "" }));
        send(idle);
        stream(send, reply(id, "B", valid("CURRENT")));
      },
    ]);
    expect(result.review.report.summary).toBe("CURRENT");
    expect(result.effectiveModel).toBe("fixture/B");
  });

  it.each([
    [invalid, "REPAIRED", "fixture/C", 6],
    [invalid + " ", "REPAIRED", "fixture/C", 6],
    [valid("CURRENT"), "CURRENT", "fixture/B", 3],
  ] as const)(
    "counts a new stored reply even for repeated text %j",
    async (text, summary, model, tokens) => {
      let previous = "";
      const result = await review(
        [
          (send, id) => {
            previous = id;
            rejectFirst(send, id);
          },
          waitForHistory,
          finish,
        ],
        {
          onMessages: (response, id) =>
            json(response, [
              reply(previous, "A", invalid, usage(1)),
              reply(id, "B", text, usage(2)),
              reply("unrelated", "old", valid("STALE"), usage(99)),
            ]),
        },
      );
      expect(result.review.report.summary).toBe(summary);
      expect(result.effectiveModel).toBe(model);
      expect(result.review.usage?.tokens.input).toBe(tokens);
    },
  );

  it("never settles a pending retry from an earlier answer or error", async () => {
    const deadline = new AbortController();
    let previous = "";
    let retryReads = 0;
    await expect(
      review(
        [
          (send, id) => {
            previous = id;
            rejectFirst(send, id);
          },
          waitForHistory,
        ],
        {
          deadline: deadline.signal,
          onMessages: (response, id) => {
            json(response, [
              reply(previous, "A", invalid),
              reply(previous, "late", valid("OLD")),
              reply(previous, "error", "", failure),
            ]);
            // A second read shows that the first did not settle the retry. Expiring sooner would
            // report a wrongly accepted reply as a timeout too.
            if (id !== previous && ++retryReads === 2) setImmediate(() => deadline.abort());
          },
        },
      ),
    ).rejects.toThrow(/timed out/i);
  });

  it("reports a validation failure if every fresh reply is malformed", async () => {
    let attempts = 0;
    const malformed: Prompt = (send, id) => stream(send, reply(id, "bad-" + ++attempts, invalid));
    const prompts = Array.from({ length: SCHEMA_VALIDATION_MAX_ATTEMPTS }, () => malformed);
    await expect(review(prompts)).rejects.toBeInstanceOf(SchemaValidationError);
    expect(attempts).toBe(SCHEMA_VALIDATION_MAX_ATTEMPTS);
  });

  it("fails on a reply error explicitly owned by the retry", async () => {
    await expect(
      review([rejectFirst, (send, id) => stream(send, reply(id, "B", "", failure))]),
    ).rejects.toThrow(/fixture failure/);
  });

  it.each([
    [sessionError, "fixture failure"],
    [quota, "rate limit reached"],
  ] as const)(
    "attributes %j only on the first attempt and retains it in retry timeout diagnostics",
    async (event, reason) => {
      const fail: Prompt = (send) => send(event);
      await expect(review([fail])).rejects.toThrow(reason);
      const deadline = new AbortController();
      await expect(
        review([rejectFirst, fail], {
          deadline: deadline.signal,
          onProgress: (progress) => {
            // Expire only after the retry has received the failure.
            if (progress.message.includes(reason)) setImmediate(() => deadline.abort());
          },
        }),
      ).rejects.toThrow(new RegExp("timed out.*" + reason, "i"));
    },
  );

  it.each(["before", "after"])(
    "never publishes a tool document when tool metadata comes %s its text",
    async (order) => {
      const result = await review([
        rejectFirst,
        (send, id) => {
          const tool = reply(id, "tool", valid("TOOL"), {
            finish: "tool-calls",
            time: { created: 1, completed: 2 },
          });
          const update = { type: "message.updated", properties: { info: tool.info } };
          if (order === "before") send(update);
          else
            send({
              type: "message.updated",
              properties: { info: { ...tool.info, finish: "", time: { created: 1 } } },
            });
          for (const part of tool.parts)
            send({ type: "message.part.updated", properties: { part } });
          if (order === "after") send(update);
          send(idle);
          stream(send, reply(id, "B", valid("CURRENT"), { time: { created: 3 } }));
        },
      ]);
      expect(result.review.report.summary).toBe("CURRENT");
    },
  );

  it("recovers a missed suffix from history even after idle", async () => {
    const result = await review(
      [
        rejectFirst,
        (send, id) => {
          send(idle);
          stream(send, reply(id, "B", valid("CURRENT").slice(0, 24)));
        },
      ],
      { onMessages: (res, id) => json(res, [reply(id, "B", valid("CURRENT"))]) },
    );
    expect(result.review.report.summary).toBe("CURRENT");
  });

  it.each([
    idle,
    { type: "session.status", properties: { sessionID: "session", status: { type: "idle" } } },
  ])("repairs a completed unmarked answer recovered after %j", async (event) => {
    const result = await review(
      [
        rejectFirst,
        (send, id) => {
          if (event.type === "session.status") stream(send, reply(id, "B", "missing marker"));
          send(event);
        },
        finish,
      ],
      {
        onMessages: (res, id) =>
          json(res, [
            reply(id, "B", "missing marker", {
              finish: "",
              time: { created: 1, completed: 2 },
            }),
          ]),
      },
    );
    expect(result.review.report.summary).toBe("REPAIRED");
  });

  it("can repair the initial answer even when history is unavailable", async () => {
    const result = await review(
      [
        (send, id) => {
          stream(send, reply(id, "A", "missing marker"));
          send(idle);
        },
        finish,
      ],
      {
        onMessages: (res) => res.writeHead(503).end(),
      },
    );
    expect(result.review.report.summary).toBe("REPAIRED");
  });

  it.each([
    { estimate: 1, stored: 3, final: false, expected: 1 },
    { estimate: undefined, stored: 1, final: false, expected: 1 },
    { estimate: 1, stored: 3, final: true, expected: 3 },
  ])(
    "uses late history to fill or finalize usage, without replacing newer estimates ($expected)",
    async ({ estimate, stored, final, expected }) => {
      let release: (() => void) | undefined;
      const result = await review(
        [
          (send, id) => stream(send, reply(id, "A", "partial", { finish: "", ...usage(estimate) })),
          () => release?.(),
        ],
        {
          onMessages: (res, id, send) => {
            if (release) return json(res, [reply(id, "B", valid("CURRENT"), usage(2))]);
            release = () =>
              json(res, [
                reply(id, "A", valid("OLD"), {
                  ...usage(stored),
                  time: final ? { created: 1, completed: 2 } : { created: 1 },
                }),
              ]);
            stream(send, reply(id, "A", invalid));
          },
        },
      );
      expect(result.review.report.summary).toBe("CURRENT");
      expect(result.review.usage?.tokens.input).toBe(expected + 2);
    },
  );

  it("prefers stream usage to a concurrent estimate from history", async () => {
    let release: (() => void) | undefined;
    const result = await review([rejectFirst, waitForHistory], {
      onMessages: (res, id, send) => {
        release = () => json(res, [reply(id, "B", valid("CURRENT"), usage(1))]);
        stream(send, reply(id, "B", "partial", { finish: "", ...usage(2) }));
      },
      onProgress: (event) => {
        if (event.type !== "output") return;
        release?.();
        release = undefined;
      },
    });
    expect(result.review.usage?.tokens.input).toBe(3);
  });

  it.each(["stream", "history"])(
    "keeps completed usage when a delayed %s estimate arrives",
    async (channel) => {
      let previous = "",
        stored = false;
      const result = await review(
        [
          (send, id) => {
            previous = id;
            rejectFirst(send, id);
          },
          waitForHistory,
        ],
        {
          onMessages: (res, id, send) => {
            if (!stored) {
              stored = true;
              return json(res, [
                reply(previous, "A", invalid, { ...usage(3), time: { created: 1, completed: 2 } }),
              ]);
            }
            const estimate = reply(previous, "A", invalid, usage(1));
            const answer = reply(id, "B", valid("CURRENT"), usage(2));
            if (channel === "history") return json(res, [estimate, answer]);
            stream(send, estimate);
            stream(send, answer);
            json(res, []);
          },
        },
      );
      expect(result.review.usage?.tokens.input).toBe(5);
    },
  );
});

function usage(input: number | undefined) {
  if (input === undefined) return undefined;
  return { cost: 0, tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } };
}

function stream(send: SendEvent, message: ReturnType<typeof reply>) {
  send({ type: "message.updated", properties: { info: message.info } });
  for (const part of message.parts) send({ type: "message.part.updated", properties: { part } });
}

async function review(
  prompts: Prompt[],
  options: {
    onMessages?: (res: ServerResponse, id: string, send: SendEvent) => void;
    onProgress?: (event: ReviewProgressEvent) => void;
    /** Replaces the review's time limit. */
    deadline?: AbortSignal;
  } = {},
) {
  const seen = new Set<string>();
  const fixture = await startServer({
    onPrompt(response, send, id) {
      const prompt = prompts[seen.size];
      if (!id || seen.has(id) || !prompt) {
        response.writeHead(400).end();
        return;
      }
      seen.add(id);
      response.writeHead(204).end();
      prompt(send, id);
    },
    onMessages: options.onMessages ?? ((response) => json(response, [])),
  });
  try {
    const config = DiffOwlConfigSchema.parse({
      server: { port: fixture.port, auto_start: false },
      timeout: REVIEW_LIMIT_SECONDS,
    });
    const { deadline } = options;
    if (deadline) {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
        ms === REVIEW_LIMIT_SECONDS * 1000 ? deadline : timeout(ms),
      );
    }
    const executor = createFixtureExecutor(fixture.port);
    return await executor.execute({
      review: {
        target: { kind: "staged" },
        directory: "/repo",
        config,
        depth: "default",
        onProgress: options.onProgress ?? (() => {}),
      },
    });
  } finally {
    await fixture.close();
  }
}
