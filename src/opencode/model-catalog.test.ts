import { describe, expect, it, vi } from "vitest";
import {
  resolveOpenCodeModel,
  resolveOpenCodeModelFromCatalog,
  splitOpenCodeModel,
} from "./model-catalog.js";

describe("OpenCode model selection", () => {
  it("resolves a line within its provider using only active, enabled entries", () => {
    expect(
      resolveOpenCodeModel("openai/luna", [
        { provider: "openai", id: "gpt-6-luna", status: "active", enabled: true, released: 1 },
        { provider: "openai", id: "gpt-6.1-luna", status: "active", enabled: true, released: 2 },
        { provider: "openai", id: "gpt-7-luna", status: "deprecated", enabled: true, released: 3 },
        { provider: "openai", id: "gpt-8-luna", status: "active", enabled: false, released: 4 },
        { provider: "other", id: "gpt-9-luna", status: "active", enabled: true, released: 5 },
      ]),
    ).toBe("openai/gpt-6.1-luna");
  });

  it("preserves native aliases and explicit IDs, including nested provider paths", () => {
    expect(
      resolveOpenCodeModel("anthropic/sonnet", [
        { provider: "anthropic", id: "sonnet", status: "active" },
        { provider: "anthropic", id: "claude-sonnet-5", status: "active" },
      ]),
    ).toBe("anthropic/sonnet");
    const pin = "openrouter/anthropic/claude-sonnet-5";
    expect(resolveOpenCodeModel(pin, [])).toBe(pin);
    expect(splitOpenCodeModel(pin)).toEqual({
      providerID: "openrouter",
      modelID: "anthropic/claude-sonnet-5",
    });
  });

  it("rejects missing or tied lines without looking at another provider", () => {
    expect(() =>
      resolveOpenCodeModel("openai/sonnet", [
        { provider: "anthropic", id: "claude-sonnet-5", status: "active" },
      ]),
    ).toThrow('cannot resolve model line "openai/sonnet"');
    expect(() =>
      resolveOpenCodeModel("openai/luna", [
        { provider: "openai", id: "gpt-6-luna", released: 2 },
        { provider: "openai", id: "gpt-6.1-luna", released: 2 },
      ]),
    ).toThrow("ambiguous");
  });

  it("never ranks versions from unrelated families behind one provider", () => {
    const catalog = [
      { provider: "router", id: "openai/gpt-6-spark", released: 1 },
      { provider: "router", id: "google/gemini-7-spark", released: 2 },
    ];
    for (const entries of [catalog, [...catalog].reverse()]) {
      expect(() => resolveOpenCodeModel("router/spark", entries)).toThrow("ambiguous");
    }
  });

  it("uses numeric versions when the catalog has no release dates", () => {
    expect(
      resolveOpenCodeModel("anthropic/sonnet", [
        { provider: "anthropic", id: "claude-sonnet-4-9" },
        { provider: "anthropic", id: "claude-sonnet-4-10" },
        { provider: "anthropic", id: "claude-sonnet-5-preview" },
      ]),
    ).toBe("anthropic/claude-sonnet-4-10");
  });

  it("ranks only matching releases and falls back to versions for incomplete dates", () => {
    const newer = { provider: "openai", id: "gpt-6.10-luna", released: 1 };
    const older = { provider: "openai", id: "gpt-6.9-luna", released: 2 };
    const unrelated = { provider: "openai", id: "gpt-7-sol" };
    for (const entries of [
      [newer, older],
      [older, newer],
    ]) {
      expect(resolveOpenCodeModel("openai/luna", [unrelated, ...entries])).toBe(
        "openai/gpt-6.9-luna",
      );
      expect(
        resolveOpenCodeModel("openai/luna", [...entries, { provider: "openai", id: "gpt-5-luna" }]),
      ).toBe("openai/gpt-6.10-luna");
    }
  });

  it("uses numeric versions when a release date is zero", () => {
    expect(
      resolveOpenCodeModel("openai/luna", [
        { provider: "openai", id: "gpt-6.10-luna", released: 0 },
        { provider: "openai", id: "gpt-6.9-luna", released: 0 },
      ]),
    ).toBe("openai/gpt-6.10-luna");
  });

  it("does not require a catalog for an explicit pinned ID", async () => {
    const load = vi.fn(async () => {
      throw new Error("catalog unavailable");
    });
    await expect(resolveOpenCodeModelFromCatalog("openai/gpt-6-luna", load)).resolves.toBe(
      "openai/gpt-6-luna",
    );
    expect(load).not.toHaveBeenCalled();
  });
});
