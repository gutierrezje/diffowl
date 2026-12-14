import { expect, it } from "vitest";
import { authorFamily, selectReviewer } from "./reviewers.js";

it("prefers the explicit author over the environment, then looks for an unambiguous session", () => {
  const env = { CODEX_THREAD_ID: "thread", DIFFOWL_AUTHOR: "opus" };
  expect(authorFamily(env, "astra")).toBe("openai");
  expect(authorFamily(env)).toBe("anthropic");
  expect(authorFamily({ AI_AGENT: "claude-code_2.1" })).toBe("anthropic");
  expect(authorFamily({ CODEX_THREAD_ID: "thread", CLAUDECODE: "1" })).toBe("unknown");
  expect(authorFamily({ CODEX_THREAD_ID: "thread", DIFFOWL_AUTHOR: "unknown" })).toBe("unknown");
  expect(authorFamily({})).toBe("unknown");
});

it("preserves author families when a worker reads back the normalized marker", () => {
  for (const id of ["astra", "opus", "gemini-3", "kimi-k2", "deepseek-v4"]) {
    const author = authorFamily({}, id);
    expect(author).not.toBe("unknown");
    expect(authorFamily({ DIFFOWL_AUTHOR: author })).toBe(author);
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
