import { describe, expect, it } from "vitest";
import { resolveAntigravityModel } from "./models.js";

const catalog = [
  "gemini-3-neon-high\tGemini 3 Neon (High)",
  "gemini-4-neon-high\tGemini 4 Neon (High)",
  "gemini-4-neon-low\tGemini 4 Neon (Low)",
  "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
].join("\n");

describe("Antigravity model resolution", () => {
  it("resolves the current Gemini lines and their advertised efforts", () => {
    const current = [
      "gemini-4-neon-high\tGemini Neon (High)",
      "gemini-4-carbon-low\tGemini Carbon (Low)",
      "gemini-4-carbon-high\tGemini Carbon (High)",
      "gemini-helium-high\tGemini Helium (High)",
      "gemini-helium-low\tGemini Helium (Low)",
      "gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)",
      "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
      "gemini-pro-orchestrator\tOrchestrator (Carbon)",
    ].join("\n");
    expect(resolveAntigravityModel("gemini-neon-high", current)).toBe("gemini-4-neon-high");
    expect(resolveAntigravityModel("gemini-carbon", current, "low")).toBe("gemini-4-carbon-low");
    expect(resolveAntigravityModel("gemini-helium", current, "high")).toBe("gemini-helium-high");
    expect(resolveAntigravityModel("gemini-hydrogen-medium", current)).toBe(
      "gemini-4-hydrogen-medium",
    );
    expect(resolveAntigravityModel("gemini-pro-orchestrator-neon", current)).toBe(
      "gemini-pro-orchestrator-neon",
    );
    expect(resolveAntigravityModel("gemini-pro-orchestrator", current)).toBe(
      "gemini-pro-orchestrator",
    );
    expect(() => resolveAntigravityModel("gemini-helium", current)).toThrow("ambiguous");
    expect(() => resolveAntigravityModel("gemini-4-helium-high", current)).toThrow("unavailable");
    expect(() => resolveAntigravityModel("gemini-helium-high", current, "low")).toThrow(
      "does not match",
    );
  });

  it("keeps an explicit catalog ID and resolves floating lines within the same effort", () => {
    expect(resolveAntigravityModel("gemini-3-neon-high", catalog)).toBe("gemini-3-neon-high");
    expect(resolveAntigravityModel("gemini-neon-high", catalog)).toBe("gemini-4-neon-high");
    expect(resolveAntigravityModel("claude-opus-high", catalog)).toBe("claude-opus-5-5-high");
    expect(resolveAntigravityModel("gemini-4-neon", catalog, "low")).toBe("gemini-4-neon-low");
  });

  it("prefers native names without silently changing their advertised effort", () => {
    const native = catalog + "\ngemini-neon-high\tNeon (High)\ncustom-id\tCustom";
    expect(resolveAntigravityModel("gemini-neon-high", native, "high")).toBe("gemini-neon-high");
    expect(resolveAntigravityModel("gemini-neon", native, "high")).toBe("gemini-neon-high");
    expect(resolveAntigravityModel("custom-id", native)).toBe("custom-id");
    expect(() => resolveAntigravityModel("gemini-neon-high", native, "low")).toThrow(
      "does not match",
    );
  });

  it("refuses ambiguity, unavailable pins, and conflicting effort", () => {
    expect(() => resolveAntigravityModel("gemini-neon", catalog)).toThrow("ambiguous");
    expect(() => resolveAntigravityModel("gemini-5-neon-high", catalog)).toThrow("unavailable");
    expect(() => resolveAntigravityModel("gemini-4-neon-high", catalog, "low")).toThrow(
      "does not match",
    );
    expect(() => resolveAntigravityModel("gemini-neon-high", catalog, "low")).toThrow("conflicts");
    expect(() => resolveAntigravityModel("gemini-neon-high", catalog, "ultra")).toThrow(
      "Unsupported",
    );
    expect(() => resolveAntigravityModel("gemini-neon-xhigh", catalog)).toThrow("unavailable");
  });

  it("compares stable numeric versions without guessing between equivalent IDs", () => {
    const versions = [
      "claude-opus-9-9-high\tOpus 9.9 (High)",
      "claude-opus-10-1-high\tOpus 10.1 (High)",
    ].join("\n");
    expect(resolveAntigravityModel("claude-opus-high", versions)).toBe("claude-opus-10-1-high");
    expect(() =>
      resolveAntigravityModel(
        "gemini-neon-high",
        ["gemini-4-neon-high\tNeon 4", "gemini-4-0-neon-high\tNeon 4.0"].join("\n"),
      ),
    ).toThrow("ambiguous");
  });

  it.each(["", "unrecognized output", "gemini-4-neon-high\tOne\ngemini-4-neon-high\tTwo"])(
    "rejects malformed catalog %j",
    (output) =>
      expect(() => resolveAntigravityModel("gemini-4-neon-high", output)).toThrow("catalog"),
  );
});
