import { describe, expect, it, vi } from "vitest";
import type { ClaudeReviewExecutorOptions } from "../claude/executor.js";
import type { CodexReviewExecutorOptions } from "../codex/executor.js";
import type { ReviewExecutionResult, ReviewExecutor } from "./types.js";
import { createSelectedReviewExecutor } from "./executor.js";
import { createSingleReviewAssignment } from "./provenance.js";

const openCodeExecutor: ReviewExecutor = { execute: vi.fn() };
const createCursor = vi.fn(() => openCodeExecutor);
const createClaude = vi.fn(() => openCodeExecutor);
const codexExecutor: ReviewExecutor = { execute: vi.fn() };

describe("createSelectedReviewExecutor", () => {
  it("routes Cursor through its adapter and records Cursor provenance", async () => {
    const adapter = completedExecutor({ effectiveModel: "composer-2.5" });
    const cursorFactory = vi.fn(() => adapter);
    const executor = createSelectedReviewExecutor(
      createSingleReviewAssignment(
        {
          backend: "cursor",
          requestedModel: "composer-2.5",
          source: { backend: "command", model: "command" },
        },
        { kind: "backend-default" },
      ),
      {
        createOpenCode: () => openCodeExecutor,
        createCodex: () => codexExecutor,
        createCursor: cursorFactory,
        createClaude,
      },
    );
    const result = await executor.execute(reviewExecutorOptions("composer-2.5"));
    expect(cursorFactory).toHaveBeenCalledWith({ model: "composer-2.5" });
    expect(result.runtimeProvenance).toMatchObject({
      backend: "cursor",
      requestedModel: "composer-2.5",
      effectiveModel: "composer-2.5",
      sessionId: "review-session",
      terminalOutcome: "completed",
      reasoningEffort: null,
    });
  });
  it("constructs only the selected OpenCode adapter", () => {
    const createOpenCode = vi.fn(() => openCodeExecutor);
    const createCodex = vi.fn(() => codexExecutor);

    const executor = createSelectedReviewExecutor(
      createSingleReviewAssignment(
        {
          backend: "opencode",
          requestedModel: "provider/model",
          source: { backend: "default", model: "local" },
        },
        { kind: "backend-default" },
      ),
      { createOpenCode, createCodex, createCursor, createClaude },
    );

    expect(executor).not.toBe(openCodeExecutor);
    expect(createOpenCode).toHaveBeenCalledOnce();
    expect(createCodex).not.toHaveBeenCalled();
  });

  it("passes the explicit Codex model, reasoning variant, and executable to the Codex adapter", () => {
    let options: CodexReviewExecutorOptions | undefined;
    const createCodex = vi.fn((input: CodexReviewExecutorOptions) => {
      options = input;
      return codexExecutor;
    });

    const executor = createSelectedReviewExecutor(
      createSingleReviewAssignment(
        {
          backend: "codex",
          requestedModel: "gpt-5.4",
          source: { backend: "command", model: "command" },
        },
        { kind: "variant", value: "thinking" },
      ),
      { createOpenCode: () => openCodeExecutor, createCodex, createCursor, createClaude },
      { DIFFOWL_CODEX_EXECUTABLE: "/opt/codex" },
    );

    expect(executor).not.toBe(codexExecutor);
    expect(options).toMatchObject({
      command: { executable: "/opt/codex" },
      model: "gpt-5.4",
      reasoningVariant: "thinking",
    });
  });

  it("routes Claude through its CLI adapter with a bare model and executable", () => {
    const createClaudeFactory = vi.fn((input: ClaudeReviewExecutorOptions) => {
      void input;
      return openCodeExecutor;
    });

    createSelectedReviewExecutor(
      createSingleReviewAssignment(
        {
          backend: "claude",
          requestedModel: "sonnet",
          source: { backend: "command", model: "command" },
        },
        { kind: "variant", value: "xhigh" },
      ),
      {
        createOpenCode: () => openCodeExecutor,
        createCodex: () => codexExecutor,
        createCursor,
        createClaude: createClaudeFactory,
      },
      { DIFFOWL_CLAUDE_EXECUTABLE: "/opt/claude" },
    );

    expect(createClaudeFactory).toHaveBeenCalledWith({
      model: "sonnet",
      command: { executable: "/opt/claude" },
      closeTimeoutMs: 5_000,
    });
  });

  it("returns provider-neutral provenance for the selected reviewer assignment", async () => {
    const adapter = completedExecutor({ effectiveModel: "gpt-5.6-luna-2026-08-20" });
    const assignment = createSingleReviewAssignment(
      {
        backend: "codex",
        requestedModel: "gpt-5.6-luna",
        source: { backend: "local", model: "local" },
      },
      { kind: "variant", value: "max" },
    );
    const executor = createSelectedReviewExecutor(
      assignment,
      {
        createOpenCode: () => openCodeExecutor,
        createCodex: () => adapter,
        createCursor,
        createClaude,
      },
      {},
    );

    const result = await executor.execute(reviewExecutorOptions("gpt-5.6-luna", "max"));

    expect(result.runtimeProvenance).toEqual({
      cohortId: null,
      reviewerId: "single",
      role: "single",
      backend: "codex",
      requestedModel: "gpt-5.6-luna",
      effectiveModel: "gpt-5.6-luna-2026-08-20",
      preferenceSource: { backend: "local", model: "local" },
      reasoningEffort: "max",
      sessionId: "review-session",
      terminalOutcome: "completed",
    });
  });

  it("records an unavailable OpenCode effective model as unknown", async () => {
    const adapter = completedExecutor({});
    const executor = createSelectedReviewExecutor(
      createSingleReviewAssignment(
        {
          backend: "opencode",
          requestedModel: "provider/model",
          source: { backend: "default", model: "local" },
        },
        { kind: "variant", value: "high" },
      ),
      {
        createOpenCode: () => adapter,
        createCodex: () => codexExecutor,
        createCursor,
        createClaude,
      },
    );

    const result = await executor.execute(reviewExecutorOptions("provider/model", "high"));

    expect(result.runtimeProvenance).toMatchObject({
      backend: "opencode",
      requestedModel: "provider/model",
      effectiveModel: null,
      reviewerId: "single",
      role: "single",
      sessionId: "review-session",
    });
  });
});

function completedExecutor(input: { effectiveModel?: string }): ReviewExecutor {
  return {
    execute: vi.fn(async () => {
      const result: ReviewExecutionResult = {
        review: {
          report: { summary: "No findings.", findings: [] },
          sessionId: "review-session",
        },
        timings: [],
      };
      if (input.effectiveModel !== undefined) result.effectiveModel = input.effectiveModel;
      return result;
    }),
  };
}

function reviewExecutorOptions(model: string, effort?: "high" | "max") {
  return {
    review: {
      target: { kind: "last-commit" } as const,
      directory: "/repo",
      config: {
        model,
        server: { port: 4096, auto_start: false },
        context: { depth: "default" as const },
        reasoning:
          effort === undefined
            ? { kind: "backend-default" as const }
            : { kind: "variant" as const, value: effort },
        retention: {
          hook_log_kb: 1024,
          failed_execution_days: 14,
          failed_execution_limit: 200,
          finding_recurrence_days: 14,
        },
        gate: { fail_on_findings: false },
        timeout: 300,
        min_confidence: "medium" as const,
        include: ["**/*"],
        exclude: [],
        rules: [],
        focus: [],
        skip_doc_only: false,
        verbose: false,
      },
      depth: "default" as const,
    },
  };
}
