import type { SessionMessageInfo } from "@opencode/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASELINE_AGENT_PROMPT } from "../eval/baseline.js";
import { REVIEW_AGENT_PROMPT } from "../review/prompt.js";
import { inspectV2Attempt, stopV2Session } from "./v2-review.js";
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

describe("OpenCode 2 review evidence", () => {
  it("waits for the prompt's stored idle outcome even when the text is complete", () => {
    expect(inspectV2Attempt(messages, "prompt")).toEqual({ kind: "pending" });
    expect(
      inspectV2Attempt(
        [
          ...messages,
          {
            type: "idle",
            id: "idle",
            time: { created: 3 },
            outcome: "succeeded",
          },
        ],
        "other",
      ),
    ).toEqual({ kind: "pending" });
  });

  it("rejects failed and interrupted outcomes even with valid text", () => {
    for (const outcome of ["failed", "interrupted"] as const) {
      expect(
        inspectV2Attempt(
          [
            ...messages,
            {
              type: "idle",
              id: "idle",
              time: { created: 3 },
              outcome,
            },
          ],
          "prompt",
        ),
      ).toEqual({ kind: "failed", outcome });
    }
  });

  it("returns only the completed prompt's assistant output and observed model", () => {
    expect(
      inspectV2Attempt(
        [
          ...messages,
          {
            type: "idle",
            id: "idle",
            time: { created: 3 },
            outcome: "succeeded",
          },
        ],
        "prompt",
      ),
    ).toEqual({
      kind: "completed",
      text: 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}',
      model: { providerID: "provider", id: "model" },
      usage: [
        { tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: null },
      ],
    });
  });

  it("does not reuse earlier text when the final assistant message has no text", () => {
    expect(() =>
      inspectV2Attempt(
        [
          ...messages,
          {
            type: "assistant",
            id: "tool",
            agent: "diffowl-review",
            model: { providerID: "provider", id: "model" },
            content: [],
            time: { created: 3 },
          },
          { type: "idle", id: "idle", time: { created: 4 }, outcome: "succeeded" },
        ],
        "prompt",
      ),
    ).toThrow("without an assistant response");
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
