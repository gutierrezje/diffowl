import { Server } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { startProcessLease } from "../state/process-lease.js";
import { getReviewBackendFailureGuidance } from "./guidance.js";

describe("getReviewBackendFailureGuidance", () => {
  it("identifies a blocked local listener before offering backend advice", async () => {
    const denied = new Error("listen EPERM: operation not permitted 127.0.0.1");
    const listen = vi.spyOn(Server.prototype, "listen").mockImplementation(() => {
      throw denied;
    });
    try {
      const failure = await startProcessLease().catch((error: Error) => error);
      expect(failure).toMatchObject({
        message: expect.stringContaining(`local review listener on 127.0.0.1: ${denied.message}`),
        cause: denied,
      });
      expect(getReviewBackendFailureGuidance("claude", failure)).toEqual([]);
    } finally {
      listen.mockRestore();
    }
  });

  it("directs Cursor SDK authentication failures to its own login", () => {
    const guidance = getReviewBackendFailureGuidance("cursor", "Missing API key").join("\n");
    expect(guidance).toContain("diffowl cursor login");
    expect(guidance).toContain("Cursor CLI login is separate");
    expect(guidance).not.toContain("Codex");
  });

  it.each([
    {
      message: "Codex CLI executable was not found.",
      expected: ["Codex runtime is not installed", "ensure `codex` is on PATH"],
    },
    {
      message: "Codex account is not authenticated.",
      expected: ["Codex authentication is missing", "sign in with ChatGPT"],
    },
    {
      message: "Codex protocol is incompatible: missing turn/start.",
      expected: ["Codex runtime is incompatible", "Update the Codex CLI"],
    },
    {
      message: "Unsupported model gpt-missing.",
      expected: ["Codex rejected the selected model", "diffowl model <model-id>"],
    },
  ])("names Codex and gives a deterministic action for $message", ({ message, expected }) => {
    const guidance = getReviewBackendFailureGuidance("codex", message).join("\n");

    for (const fragment of expected) expect(guidance).toContain(fragment);
  });

  it.each([
    {
      message: "Claude CLI executable was not found (ENOENT).",
      expected: ["Claude Code CLI is not installed", "ensure `claude` is on PATH"],
    },
    {
      message: "Claude authentication is missing.",
      expected: ["Claude Code authentication is missing", "`claude auth login`"],
    },
    {
      message: "Login expired",
      expected: ["Claude Code authentication is missing", "`claude auth login`"],
    },
    {
      message:
        "Login expired · Run /login to sign in again, or re-authenticate your Anthropic profile",
      expected: ["Claude Code authentication is missing", "`claude auth login`"],
    },
    {
      message: "Unknown model sonnet-next.",
      expected: ["Claude rejected the selected model", "diffowl model <model-id>"],
    },
  ])("gives Claude Code recovery steps for $message", ({ message, expected }) => {
    const guidance = getReviewBackendFailureGuidance("claude", message).join("\n");

    for (const fragment of expected) expect(guidance).toContain(fragment);
    expect(guidance.toLowerCase()).not.toMatch(/subscription|entitlement|billing/);
  });

  it.each([
    "Claude model claude-3-5-sonnet is not supported.",
    'The requested model "claude-opus-next" is invalid.',
  ])("directs Claude model rejection to model selection for %s", (message) => {
    const guidance = getReviewBackendFailureGuidance("claude", message).join("\n");

    expect(guidance).toContain("Claude rejected the selected model");
    expect(guidance).toContain("diffowl model <model-id>");
  });

  it("does not mistake a structured validation path for a Claude model rejection", () => {
    const guidance = getReviewBackendFailureGuidance(
      "claude",
      'Claude Code review failed. [{"path":["model"],"code":"invalid_type","message":"Invalid input"}]',
    ).join("\n");

    expect(guidance).toContain("Claude Code review failed");
    expect(guidance).not.toContain("rejected the selected model");
    expect(guidance).not.toContain("diffowl model <model-id>");
  });

  it("does not classify changed repository paths as Claude runtime failures", () => {
    const guidance = getReviewBackendFailureGuidance(
      "claude",
      new Error(
        "Repository changed during Claude review: src/auth/session.ts, src/model/unknown.ts.",
      ),
    ).join("\n");

    expect(guidance).toContain("repository changed during the Claude review");
    expect(guidance).not.toContain("claude auth login");
    expect(guidance).not.toContain("rejected the selected model");
  });

  it("preserves the existing OpenCode guidance", () => {
    expect(getReviewBackendFailureGuidance("opencode", "ECONNREFUSED")).toContain(
      "Start the managed server: diffowl server start",
    );
  });

  it("classifies a Codex RPC model rejection without echoing provider data", () => {
    const guidance = getReviewBackendFailureGuidance("codex", {
      message: "App Server request failed.",
      rpcError: { code: -32000, message: "Unknown model", data: { account: "private" } },
    }).join("\n");

    expect(guidance).toContain("Codex rejected the selected model");
    expect(guidance).not.toContain("private");
  });

  it("explains a structured Codex usage limit error", () => {
    const guidance = getReviewBackendFailureGuidance("codex", {
      message: "Turn failed",
      codexErrorInfo: "usageLimitExceeded",
    }).join("\n");

    expect(guidance).toContain("Codex usage limit reached");
    expect(guidance).toContain("run `/status`");
  });

  it("explains a structured Codex rate limit error", () => {
    const guidance = getReviewBackendFailureGuidance("codex", {
      message: "Turn failed",
      codexErrorInfo: "rateLimitExceeded",
    }).join("\n");

    expect(guidance).toContain("temporarily rate limited");
  });

  it("does not describe transient rate limiting as account usage exhaustion", () => {
    const guidance = getReviewBackendFailureGuidance("codex", "Rate limit exceeded").join("\n");

    expect(guidance).toContain("temporarily rate limited");
    expect(guidance).not.toContain("usage limit reached");
  });
});
