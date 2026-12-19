import type { SessionMessageInfo } from "@opencode/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASELINE_AGENT_PROMPT } from "../eval/baseline.js";
import { resolveReviewDocument, SchemaValidationError } from "../review/document.js";
import { REVIEW_AGENT_PROMPT } from "../review/prompt.js";
import {
  inspectV2Attempt,
  stopV2Session,
  validateV2Session,
  validateAttemptModels,
} from "./v2-review.js";
import { reviewAgent, reviewAgentSystem, reviewPermissions, v2ConfigContent } from "./v2-server.js";

const messages: SessionMessageInfo[] = [
  { type: "user", id: "prompt", text: "review", time: { created: 1 } },
  {
    type: "assistant",
    id: "answer",
    agent: "diffowl-review",
    model: { providerID: "provider", id: "model" },
    content: [{ type: "text", text: 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}' }],
    time: { created: 2 },
    tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
  },
];

const idle: SessionMessageInfo = {
  type: "idle",
  id: "idle",
  time: { created: 4 },
  outcome: "succeeded",
};

const emptyFinalMessages: SessionMessageInfo[] = [
  ...messages,
  {
    type: "assistant",
    id: "empty",
    agent: "diffowl-review",
    model: { providerID: "provider", id: "model" },
    content: [],
    time: { created: 3 },
  },
  idle,
];

function candidate(messages: readonly SessionMessageInfo[]) {
  const attempt = inspectV2Attempt(messages, "prompt");
  if (attempt.kind !== "completed") throw new Error(`Unexpected ${attempt.kind} attempt`);
  return attempt.text;
}

describe("OpenCode 2 session validation", () => {
  const permissions = reviewPermissions("default");
  const model = { providerID: "provider", id: "model" };
  const session = { agent: "diffowl-review", permissions, model };

  it("ignores rule key order while preserving rule order and restrictions", () => {
    const reorderedKeys = permissions.map(({ action, resource, effect }) => ({
      effect,
      resource,
      action,
    }));
    expect(() =>
      validateV2Session(
        { ...session, permissions: reorderedKeys },
        session.agent,
        permissions,
        model,
      ),
    ).not.toThrow();
    for (const changed of [
      [...permissions].reverse(),
      [...permissions, { action: "write", resource: "*", effect: "allow" as const }],
      permissions.map((rule) => ({ ...rule, resource: "other" })),
    ]) {
      expect(() =>
        validateV2Session({ ...session, permissions: changed }, session.agent, permissions, model),
      ).toThrow("requested review session policy");
    }
  });

  it("requires the reasoning variant only when the request includes one", () => {
    const requested = { ...model, variant: "high" };
    for (const returned of [model, { ...model, variant: "low" }]) {
      expect(() =>
        validateV2Session({ ...session, model: returned }, session.agent, permissions, requested),
      ).toThrow("requested reasoning variant");
    }
    expect(() =>
      validateV2Session({ ...session, model: requested }, session.agent, permissions, requested),
    ).not.toThrow();
    expect(() =>
      validateV2Session({ ...session, model: requested }, session.agent, permissions, model),
    ).not.toThrow();
  });

  it("checks every assistant model in the completed prompt against the confirmed session", () => {
    const requested = { ...model, variant: "high" };
    validateV2Session({ ...session, model: requested }, session.agent, permissions, requested);
    const low = { ...model, variant: "low" };
    const assistant = messages[1];
    if (assistant?.type !== "assistant") throw new Error("Expected assistant fixture");
    const attempt = inspectV2Attempt(
      [
        messages[0]!,
        { ...assistant, id: "intermediate", model: low, content: [] },
        assistant,
        idle,
      ],
      "prompt",
    );
    if (attempt.kind !== "completed") throw new Error("Expected a completed attempt");
    for (const models of [attempt.models, [low], [model, low]]) {
      expect(() => validateAttemptModels(models, requested)).toThrow(
        "unexpected reasoning variant",
      );
    }
    expect(() => validateAttemptModels([requested, model], requested)).not.toThrow();
    expect(() => validateAttemptModels([requested], model)).not.toThrow();
  });
});

describe("OpenCode 2 review evidence", () => {
  it("waits for the prompt's stored idle outcome even when the text is complete", () => {
    expect(inspectV2Attempt(messages, "prompt")).toEqual({ kind: "pending" });
    expect(inspectV2Attempt([...messages, idle], "other")).toEqual({ kind: "pending" });
  });

  it("rejects failed and interrupted outcomes even with valid text", () => {
    for (const outcome of ["failed", "interrupted"] as const) {
      expect(inspectV2Attempt([...messages, { ...idle, outcome }], "prompt")).toEqual({
        kind: "failed",
        outcome,
      });
    }
  });

  it("preserves only the current failed prompt's provider error", () => {
    const assistant = (id: string, message: string): SessionMessageInfo => ({
      type: "assistant",
      id,
      agent: "diffowl-review",
      model: { providerID: "provider", id: "model" },
      content: [],
      time: { created: 2 },
      error: { type: "provider", message },
    });
    const failed: SessionMessageInfo = {
      type: "idle",
      id: "failed",
      time: { created: 4 },
      outcome: "failed",
    };
    const before: SessionMessageInfo[] = [
      { type: "user", id: "previous", text: "earlier", time: { created: 1 } },
      assistant("old", "old error"),
      failed,
      messages[0]!,
    ];
    const after: SessionMessageInfo[] = [
      failed,
      { type: "user", id: "later", text: "later", time: { created: 5 } },
      assistant("new", "later error"),
    ];
    expect(
      inspectV2Attempt([...before, assistant("current", "quota exceeded"), ...after], "prompt"),
    ).toEqual({ kind: "failed", outcome: "failed", error: "quota exceeded" });
    expect(inspectV2Attempt([...before, ...after], "prompt")).toEqual({
      kind: "failed",
      outcome: "failed",
    });
  });

  it("returns only the completed prompt's assistant output and observed model", () => {
    expect(inspectV2Attempt([...messages, idle], "prompt")).toEqual({
      kind: "completed",
      text: 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}',
      models: [{ providerID: "provider", id: "model" }],
      usage: [
        { tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: null },
      ],
    });
  });

  it("repairs an empty final assistant message without reusing earlier text", async () => {
    let calls = 0;
    const sendRetry = vi.fn(async (_message: string) => {});
    const result = await resolveReviewDocument({
      waitForCandidate: async () =>
        candidate(calls++ === 0 ? emptyFinalMessages : [...messages, idle]),
      sendRetry,
    });

    expect(result).toEqual({ report: { summary: "ok", findings: [] }, attempt: 2 });
    expect(sendRetry).toHaveBeenCalledOnce();
    expect(sendRetry.mock.calls[0]?.[0]).toContain("missing FINAL_REVIEW_JSON marker");
  });

  it("fails after the repair budget when every final assistant message is empty", async () => {
    const sendRetry = vi.fn(async (_message: string) => {});
    const waitForCandidate = vi.fn(async () => candidate(emptyFinalMessages));
    const result = resolveReviewDocument({ waitForCandidate, sendRetry });
    await expect(result).rejects.toBeInstanceOf(SchemaValidationError);
    await expect(result).rejects.toMatchObject({
      name: "SchemaValidationError",
      attempts: 3,
      issues: [{ locator: "marker", message: "missing FINAL_REVIEW_JSON marker" }],
    });
    expect(waitForCandidate).toHaveBeenCalledTimes(3);
    expect(sendRetry).toHaveBeenCalledTimes(2);
  });

  it("rejects a final assistant error even if it contains valid text", () => {
    const failed: SessionMessageInfo = {
      type: "assistant",
      id: "error",
      agent: "diffowl-review",
      model: { providerID: "provider", id: "model" },
      content: [{ type: "text", text: 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}' }],
      time: { created: 3 },
      error: { type: "provider", message: "failed" },
    };
    expect(() => inspectV2Attempt([...messages, failed, idle], "prompt")).toThrow(
      "without a successful assistant response",
    );
  });

  it("rejects a successful idle without an assistant message", () => {
    expect(() => inspectV2Attempt([messages[0]!, idle], "prompt")).toThrow(
      "without a successful assistant response",
    );
  });
});

describe("OpenCode 2 cancellation cleanup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("interrupts with a fresh deadline after inbox cleanup times out", async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const list = vi.fn(
      (_input: { sessionID: string }, options?: { signal?: AbortSignal }) =>
        new Promise<never>((_, reject) => {
          const signal = options?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const cancel = vi.fn(async () => {});
    const interrupt = vi.fn(
      async (_input: { sessionID: string }, _options?: { signal?: AbortSignal }) => ({
        interrupted: true,
      }),
    );
    const cleanup = stopV2Session({ session: { inbox: { list, cancel }, interrupt } }, "session");
    await vi.advanceTimersByTimeAsync(5000);
    await expect(cleanup).resolves.toContain("queued prompt cleanup timed out");
    expect(interrupt).toHaveBeenCalledOnce();
    expect(list.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(interrupt.mock.calls[0]?.[1]?.signal).not.toBe(list.mock.calls[0]?.[1]?.signal);
    expect(interrupt.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("reports an interrupt failure after successfully cancelling queued prompts", async () => {
    const cancel = vi.fn(async () => {});
    const list = vi.fn(async () => [
      {
        id: "queued",
        sessionID: "session",
        time: { created: 1 },
        type: "user" as const,
        payload: { text: "review" },
        delivery: "queue" as const,
      },
    ]);
    const interrupt = vi.fn(async () => {
      throw new Error("sensitive response payload");
    });
    await expect(
      stopV2Session({ session: { inbox: { list, cancel }, interrupt } }, "session"),
    ).resolves.toBe("OpenCode may still be running this review. session interruption failed.");
    expect(cancel).toHaveBeenCalledWith(
      { sessionID: "session", inboxID: "queued" },
      expect.anything(),
    );
    expect(interrupt).toHaveBeenCalledOnce();
  });
});

describe("OpenCode 2 agents", () => {
  it("uses distinct, exact system prompts and only permits read tools at default depth", () => {
    const review = reviewAgent(REVIEW_AGENT_PROMPT);
    const baseline = reviewAgent(BASELINE_AGENT_PROMPT);
    expect(review).not.toBe(baseline);
    expect(reviewAgentSystem(review)).toBe(REVIEW_AGENT_PROMPT);
    expect(reviewAgentSystem(baseline)).toBe(BASELINE_AGENT_PROMPT);
    expect(() => reviewAgent("custom system")).toThrow("does not support custom");
    expect(reviewPermissions("shallow")).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
    expect(
      reviewPermissions("default")
        .slice(1)
        .map((rule) => rule.action),
    ).toEqual(["read", "glob", "grep"]);
    expect(JSON.parse(v2ConfigContent()).agents[review].system).toBe(REVIEW_AGENT_PROMPT);
    expect(JSON.parse(v2ConfigContent()).agents[baseline].system).toBe(BASELINE_AGENT_PROMPT);
  });
});
