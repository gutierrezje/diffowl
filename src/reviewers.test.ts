import { expect, it } from "vitest";
import { authorFamily, namedAuthorFamily, parseReviewers, selectReviewer } from "./reviewers.js";

it("prefers the explicit author over the environment, then looks for an unambiguous session", async () => {
  const env = { CODEX_THREAD_ID: "thread", DIFFOWL_AUTHOR: "opus" };
  expect(await authorFamily(env, "astra")).toBe("openai");
  expect(await authorFamily(env)).toBe("anthropic");
  expect(await authorFamily({ AI_AGENT: "claude-code_2.1" })).toBe("anthropic");
  expect(await authorFamily({ CODEX_THREAD_ID: "thread", CLAUDECODE: "1" })).toBe("unknown");
  expect(await authorFamily({ CODEX_THREAD_ID: "thread", DIFFOWL_AUTHOR: "unknown" })).toBe(
    "unknown",
  );
  expect(await authorFamily({})).toBe("unknown");
});

it("preserves author families when a worker reads back the normalized marker", async () => {
  for (const id of [
    "astra",
    "sol",
    "luna",
    "fable",
    "opus",
    "gemini-3",
    "neon",
    "carbon",
    "helium",
    "hydrogen",
    "kimi-k2",
    "deepseek-v4",
    "composer-2.5",
    "grok-4.7",
    "cursor-grok-4.6-high",
    "glm-5.4",
    "qwen4-max",
    "qwen3.8-flash",
    "minimax-m4",
  ]) {
    const author = namedAuthorFamily(id);
    expect(author).not.toBe("unknown");
    expect(author).not.toBe("unrecognized");
    expect(await authorFamily({ DIFFOWL_AUTHOR: author })).toBe(author);
  }
  for (const id of ["neon", "carbon", "helium", "hydrogen"]) {
    expect(namedAuthorFamily(id)).toBe("google");
  }
});

it("prefers a known different model family across providers and keeps the configured fallback order", () => {
  const custom = { backend: "cursor", model: "other" } as const;
  const same = { backend: "opencode", model: "openrouter/openai/gpt-6.2-astra" } as const;
  const different = { backend: "opencode", model: "anthropic/custom" } as const;
  expect(selectReviewer([custom, same, different], "openai")).toMatchObject({
    candidate: different,
    reason: "cross-family",
  });
  expect(selectReviewer([same, different], "unknown")).toMatchObject({
    candidate: same,
    reason: "author-unknown",
  });
  expect(selectReviewer([same], "openai")?.reason).toBe("same-family");
  expect(selectReviewer([custom], "openai")?.reason).toBe("family-unknown");
  expect(selectReviewer([], "anthropic")).toBeUndefined();
});

it("chooses the first known independent family in every ordered pair", () => {
  const models = [
    ["codex:luna", "openai"],
    ["codex:sol", "openai"],
    ["codex:gpt-6.2-astra", "openai"],
    ["codex:futureline", "openai"],
    ["claude:fable", "anthropic"],
    ["claude:haiku", "anthropic"],
    ["opencode:openrouter/anthropic/claude-opus-5", "anthropic"],
    ["opencode:google/custom", "google"],
    ["cursor:other", "unknown"],
    ["grok-build:auto", "unknown"],
    ["cursor:cursor-grok-4.6-high", "xai"],
    ["opencode:opencode-go/glm-5.4", "zhipu"],
    ["opencode:zai/custom", "zhipu"],
    ["opencode:alibaba/qwen4-coder", "qwen"],
    ["opencode:openrouter/minimax/minimax-m3", "minimax"],
    ["antigravity:gemini-4-neon-high", "google"],
    ["antigravity:gemini-4-carbon-high", "google"],
    ["antigravity:gemini-helium-high", "google"],
    ["antigravity:gemini-4-hydrogen-medium", "google"],
    ["antigravity:gemini-pro-orchestrator-neon", "google"],
    ["antigravity:claude-opus-5-5-high", "anthropic"],
  ] as const;
  for (const author of ["openai", "anthropic", "google", "xai", "zhipu", "qwen"]) {
    for (const a of models) {
      for (const b of models) {
        const candidates = parseReviewers([a[0], b[0]]);
        const firstEligible = [a, b].findIndex(
          ([, family]) => family !== "unknown" && family !== author,
        );
        const route = selectReviewer(candidates, author);
        expect(route?.candidate, `${author}: ${a[0]} ${b[0]}`).toEqual(
          candidates[Math.max(0, firstEligible)],
        );
        expect(route?.reason).toBe(
          firstEligible >= 0 ? "cross-family" : a[1] === author ? "same-family" : "family-unknown",
        );
      }
    }
  }
});
