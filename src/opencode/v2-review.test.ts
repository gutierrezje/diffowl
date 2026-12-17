import type { SessionMessageInfo } from "@opencode/client";
import { describe, expect, it } from "vitest";
import { BASELINE_AGENT_PROMPT } from "../eval/baseline.js";
import { REVIEW_AGENT_PROMPT } from "../review/prompt.js";
import { inspectV2Attempt } from "./v2-review.js";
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
