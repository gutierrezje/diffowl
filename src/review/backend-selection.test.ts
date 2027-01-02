import { describe, expect, it } from "vitest";
import {
  BackendModelSelectionSchema,
  formatReviewBackend,
  parseBackendModel,
  parseReviewBackend,
  ReviewBackendSchema,
} from "./backend-selection.js";

describe("Grok Build backend selection", () => {
  it.each(["grok-build", "cursor"])("reads %s as the backend stored as cursor", (name) => {
    expect(parseReviewBackend(name)).toBe("cursor");
    expect(BackendModelSelectionSchema.parse({ backend: name, model: "composer-2.5" })).toEqual({
      backend: "cursor",
      model: "composer-2.5",
    });
  });

  it("keeps the typed name out of stored records, which older versions read", () => {
    expect(ReviewBackendSchema.safeParse("grok-build").success).toBe(false);
  });

  it("names the backends a person can type when it rejects one", () => {
    expect(() => parseReviewBackend("grok")).toThrow(
      "expected one of opencode, codex, grok-build, claude, antigravity",
    );
  });

  it("accepts an SDK model id without an OpenCode provider prefix", () => {
    expect(parseBackendModel("cursor", " composer-2.5 ")).toBe("composer-2.5");
    expect(formatReviewBackend("cursor")).toBe("Grok Build (Cursor SDK)");
    expect(() => parseBackendModel("cursor", "cursor/composer-2.5")).toThrow();
  });
});

describe("Claude backend selection", () => {
  it("accepts a bare Claude model id and rejects provider-prefixed ids", () => {
    expect(parseReviewBackend("claude")).toBe("claude");
    expect(parseBackendModel("claude", " sonnet ")).toBe("sonnet");
    expect(formatReviewBackend("claude")).toBe("Claude");
    expect(BackendModelSelectionSchema.parse({ backend: "claude", model: "sonnet" })).toEqual({
      backend: "claude",
      model: "sonnet",
    });
    expect(() => parseBackendModel("claude", "anthropic/sonnet")).toThrow();
  });
});
