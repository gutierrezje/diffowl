import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execa } from "execa";
import type { ReviewProgressEvent } from "../review/types.js";
import { UNKNOWN_REVIEW_EXECUTION_EVIDENCE } from "../review/execution-evidence.js";
import {
  createReviewExecutionTelemetry,
  type ReviewExecutionTelemetryEvent,
} from "../review/execution-telemetry.js";
import { ReviewCancelledError } from "../review/errors.js";
import type { DiffOwlConfig } from "../config.js";
import { SchemaValidationError } from "../review/document.js";
import { renderReviewAgentPrompt } from "../review/prompt.js";
import {
  CLEANUP_LIMIT_MS,
  holdTimeLimits,
  REVIEW_LIMIT_MS,
  waitDuring,
} from "../test/time-limits.js";
import { AppServerPeerError } from "./app-server-peer.js";
import { readCodexRequestLog } from "./test-support.js";
import {
  CodexRepositoryMutatedError,
  CodexReviewCancelledError,
  CodexTeardownError,
  executeCodexReview,
  getCodexReviewFailureEvidence,
  type CodexReviewInput,
} from "./review-runner.js";

const fixture = fileURLToPath(new URL("./fixtures/mock-app-server.mjs", import.meta.url));
const agentInstructions = { intro: "system instructions", guidance: "system guidance" };
const userPrompt = "user prompt";
const config: DiffOwlConfig = {
  server: { port: 4096, auto_start: false },
  context: { depth: "default" },
  retention: { hook_log_kb: 1024, failed_execution_days: 14, failed_execution_limit: 200 },
  gate: { fail_on_findings: false },
  publish: { attribution: true },
  timeout: 30,
  min_confidence: "medium",
  include: ["**/*"],
  exclude: [],
  rules: [],
  focus: [],
  skip_doc_only: false,
  verbose: false,
};

describe("executeCodexReview", () => {
  it("runs one native-schema review over the real App Server child", async () => {
    const events: ReviewProgressEvent[] = [];
    const telemetry: ReviewExecutionTelemetryEvent[] = [];
    const outcome = await executeCodexReview({
      ...makeInput("output-schema"),
      onProgress: (event) => events.push(event),
      onTelemetry: (event) => telemetry.push(event),
    });

    expect(outcome.reviewResult).toEqual({
      report: { summary: "schema summary", findings: [] },
      sessionId: "thread-1",
      usage: {
        tokens: { input: 100, output: 200, reasoning: 19, cache: { read: 10, write: 2 } },
        cost: null,
      },
    });
    expect(outcome.evidence).toMatchObject({
      authKind: "chatgpt",
      requiresOpenaiAuth: true,
      requestedModel: "gpt-5-codex",
      effectiveModel: "gpt-5-codex",
      modelProvider: "openai",
      approvalPolicy: "never",
      sandbox: "read-only",
      networkAccess: false,
      threadId: "thread-1",
      turnIds: ["turn-1"],
      documentMode: "native-json",
      attempts: 1,
      terminalStatus: "completed",
      usagePresent: true,
      developerInstructionsSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      close: { kind: "eof", code: 0 },
    });
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["server", "session", "output", "idle"]),
    );
    expect(telemetry).toEqual(
      expect.arrayContaining([
        { type: "phase", phase: "turn-start", attempt: 1 },
        { type: "phase", phase: "provider-work", attempt: 1 },
        { type: "activity", activity: "provider" },
        { type: "phase", phase: "validation-repair", attempt: 1 },
        { type: "validation", outcome: "accepted" },
      ]),
    );
  });

  it("isolates the reviewer from unrelated Codex capabilities", async () => {
    const outcome = await executeCodexReview(makeInput("review-capabilities"));

    expect(outcome.reviewResult.report.summary).toBe("schema summary");
  });

  it("allows the reviewer to continue while tool use is making progress", async () => {
    const telemetry: ReviewExecutionTelemetryEvent[] = [];
    const outcome = await executeCodexReview({
      ...makeInput("extended-exploration"),
      onTelemetry: (event) => telemetry.push(event),
    });

    expect(outcome.reviewResult.report.summary).toBe("schema summary");
    expect(
      telemetry.filter((event) => event.type === "activity" && event.activity === "tool"),
    ).toHaveLength(9);
  });

  // Windows can give the ID of an exited process to a new one, such as DiffOwl's own Git commands.
  it("keeps a completed review when another process reuses the Codex PID", async () => {
    reusePids();
    const outcome = await executeCodexReview(makeInput("output-schema"));
    expect(outcome.reviewResult.report.summary).toBe("schema summary");
    expect(outcome.evidence).toMatchObject({ close: { kind: "eof" }, pidAliveAfterClose: false });
  });

  it("reports a cancellation when another process reuses the Codex PID", async () => {
    reusePids();
    const controller = new AbortController();
    const error = await executeCodexReview({
      ...makeInput("cancel-active"),
      signal: controller.signal,
      onProgress: (event) => {
        if (event.type === "output") controller.abort();
      },
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(CodexReviewCancelledError);
    expect(getCodexReviewFailureEvidence(error)).toMatchObject({ pidAliveAfterClose: false });
  });

  it("ignores ordinary items and uses the active turn's final agent message", async () => {
    const telemetry: ReviewExecutionTelemetryEvent[] = [];
    const outcome = await executeCodexReview({
      ...makeInput("authoritative"),
      onTelemetry: (event) => telemetry.push(event),
    });
    expect(outcome.reviewResult.report.summary).toBe("authoritative summary");
    expect(telemetry).toEqual(
      expect.arrayContaining([
        { type: "phase", phase: "tool-activity", attempt: 1 },
        { type: "activity", activity: "tool" },
      ]),
    );
    expect(
      telemetry.filter((event) => event.type === "activity" && event.activity === "tool"),
    ).toHaveLength(4);
  });

  it("correlates agent deltas and completions by item id", async () => {
    const outcome = await executeCodexReview(makeInput("item-correlation"));
    expect(outcome.reviewResult.report.summary).toBe("schema summary");
  });

  it("accepts a completed agent message without a preceding delta", async () => {
    const outcome = await executeCodexReview(makeInput("completed-no-delta"));
    expect(outcome.reviewResult.report.summary).toBe("schema summary");
  });

  it("accepts an empty agent message while the item is starting", async () => {
    const outcome = await executeCodexReview(makeInput("empty-started-agent-message"));
    expect(outcome.reviewResult.report.summary).toBe("schema summary");
  });

  it("accepts queued completion when output progress triggers cancellation", async () => {
    const controller = new AbortController();
    const outcome = await executeCodexReview({
      ...makeInput("completed-no-delta"),
      signal: controller.signal,
      onProgress: (event) => {
        if (event.type === "output") controller.abort();
      },
    });

    expect(outcome.reviewResult.report.summary).toBe("schema summary");
    expect(outcome.evidence).toMatchObject({
      terminalStatus: "completed",
      interrupt: null,
    });
  });

  it("accepts completion when in-flight usage crosses the cancellation grace", async () => {
    // The mock sends usage, then completion, 300ms after the previous event. Two gaps exceed the
    // 500ms idle window, so completion arrives only because usage extended the window. The
    // margins are hundreds of milliseconds because loaded Windows runners delayed the previous
    // 20ms and 40ms gaps past the default 50ms window.
    const controller = new AbortController();
    const outcome = await executeCodexReview({
      ...makeInput("completion-after-cancel-usage"),
      abortReconciliation: { idleMs: 500, maxMs: 5_000 },
      signal: controller.signal,
      onProgress: (event) => {
        if (event.type === "output") controller.abort();
      },
    });

    expect(outcome.reviewResult.report.summary).toBe("schema summary");
    expect(outcome.evidence).toMatchObject({
      terminalStatus: "completed",
      interrupt: null,
    });
  });

  it("reports file changes as a stable policy violation", async () => {
    await expect(executeCodexReview(makeInput("file-change"))).rejects.toMatchObject({
      kind: "policy-violation",
    });
  });

  it("uses the shared native system prompt without a marker", async () => {
    const outcome = await executeCodexReview(makeInput("output-schema-default", false));
    expect(outcome.reviewResult.report).toEqual({ summary: "schema summary", findings: [] });
    expect(outcome.evidence).toMatchObject({
      documentMode: "native-json",
      attempts: 1,
      turnIds: ["turn-1"],
    });
  });

  it("uses a marker-free replacement prompt for an output-schema retry", async () => {
    const telemetry: ReviewExecutionTelemetryEvent[] = [];
    const outcome = await executeCodexReview({
      ...makeInput("output-schema-retry"),
      onTelemetry: (event) => telemetry.push(event),
    });
    expect(outcome.reviewResult.report.summary).toBe("schema summary");
    expect(outcome.evidence.attempts).toBe(2);
    expect(telemetry).toEqual(
      expect.arrayContaining([
        { type: "phase", phase: "validation-repair", attempt: 1 },
        { type: "validation", outcome: "retry" },
        { type: "phase", phase: "turn-start", attempt: 2 },
        { type: "validation", outcome: "accepted" },
      ]),
    );
  });

  it("does not query model capabilities or send effort when no variant is selected", async () => {
    const outcome = await executeCodexReview(makeInput("reasoning-no-variant"));

    expect(outcome.reviewResult.report).toEqual({ summary: "schema summary", findings: [] });
    expect(outcome.evidence.events).not.toContain("sent:model/list");
  });

  it.each([
    { mode: "catalog-review", variant: undefined, attempts: 1 },
    { mode: "catalog-review-retry", variant: "thinking", attempts: 2 },
  ])(
    "resolves a floating line once for $mode and keeps the request in the evidence",
    async ({ mode, variant, attempts }) => {
      const root = await mkdtemp(join(tmpdir(), "codex-alias-review-"));
      const directory = await realpath(root);
      const log = join(tmpdir(), `${basename(directory)}-requests.jsonl`);
      try {
        await execa("git", ["init", "-q"], { cwd: directory });
        const input = makeInput(mode, true, directory);
        const reviewInput: Parameters<typeof executeCodexReview>[0] = {
          ...input,
          model: "luna",
          env: {
            ...input.env,
            MOCK_APP_SERVER_MODEL: "gpt-6-luna",
            MOCK_APP_SERVER_REASONING_VARIANT: variant,
            MOCK_APP_SERVER_REQUEST_LOG: log,
            MOCK_APP_SERVER_CATALOG: JSON.stringify([
              [
                {
                  id: "gpt-6-luna",
                  model: "gpt-6-luna",
                  hidden: false,
                  supportedReasoningEfforts: [{ reasoningEffort: "thinking" }],
                },
                {
                  id: "gpt-6.1-luna",
                  model: "gpt-6.1-luna",
                  hidden: true,
                  supportedReasoningEfforts: [],
                },
              ],
              [
                {
                  id: "gpt-9-sol",
                  model: "gpt-9-sol",
                  hidden: false,
                  supportedReasoningEfforts: [],
                },
              ],
            ]),
          },
        };
        if (variant !== undefined) reviewInput.reasoningVariant = variant;
        const outcome = await executeCodexReview(reviewInput);
        expect(outcome.evidence).toMatchObject({
          requestedModel: "luna",
          effectiveModel: "gpt-6-luna",
          attempts,
        });
        const requests = await readCodexRequestLog(log);
        expect(
          requests.filter(({ method }) => method === "model/list").map(({ params }) => params),
        ).toEqual([
          { includeHidden: false, limit: 100 },
          { includeHidden: false, limit: 100, cursor: "page-1" },
        ]);
        expect(
          requests.filter(({ method }) => method === "thread/start").map(({ params }) => params),
        ).toEqual([{ model: "gpt-6-luna" }]);
        const expectedTurn =
          variant === undefined
            ? { model: "gpt-6-luna" }
            : { model: "gpt-6-luna", effort: variant };
        expect(
          requests.filter(({ method }) => method === "turn/start").map(({ params }) => params),
        ).toEqual(Array.from({ length: attempts }, () => expectedTurn));
      } finally {
        await rm(directory, { recursive: true, force: true });
        await rm(log, { force: true });
      }
    },
  );

  it("keeps an explicit hidden model pinned when checking reasoning", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-pinned-review-"));
    try {
      await execa("git", ["init", "-q"], { cwd: directory });
      const input = makeInput("catalog-review", true, directory);
      const outcome = await executeCodexReview({
        ...input,
        model: "gpt-6.1-luna",
        reasoningVariant: "thinking",
        env: {
          ...input.env,
          MOCK_APP_SERVER_MODEL: "gpt-6.1-luna",
          MOCK_APP_SERVER_REASONING_VARIANT: "thinking",
          MOCK_APP_SERVER_CATALOG: JSON.stringify([
            [
              {
                id: "gpt-6-luna",
                model: "gpt-6-luna",
                hidden: false,
                supportedReasoningEfforts: [],
              },
              {
                id: "gpt-6.1-luna",
                model: "gpt-6.1-luna",
                hidden: true,
                supportedReasoningEfforts: [{ reasoningEffort: "thinking" }],
              },
            ],
          ]),
        },
      });
      expect(outcome.evidence).toMatchObject({
        requestedModel: "gpt-6.1-luna",
        effectiveModel: "gpt-6.1-luna",
      });
      expect(outcome.evidence.events).toContain("received:model/list");
      expect(outcome.reviewResult.report.diagnostics).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { rows: [{ id: "gpt-8-sol", model: "gpt-8-sol", hidden: false }], message: "cannot resolve" },
    {
      rows: [
        { id: "gpt-6-luna", model: "gpt-6-luna", hidden: false },
        { id: "gpt-6.0-luna", model: "gpt-6.0-luna", hidden: false },
      ],
      message: "ambiguous matches",
    },
  ])("stops before starting a thread when a line is $message", async ({ rows, message }) => {
    const directory = await mkdtemp(join(tmpdir(), "codex-unresolved-review-"));
    const log = join(tmpdir(), `${basename(directory)}-requests.jsonl`);
    try {
      await execa("git", ["init", "-q"], { cwd: directory });
      const input = makeInput("catalog-review", true, directory);
      await expect(
        executeCodexReview({
          ...input,
          model: "luna",
          env: {
            ...input.env,
            MOCK_APP_SERVER_CATALOG: JSON.stringify([rows]),
            MOCK_APP_SERVER_REQUEST_LOG: log,
          },
        }),
      ).rejects.toThrow(message);
      const requests = await readCodexRequestLog(log);
      expect(requests.map(({ method }) => method)).toEqual([
        "initialize",
        "initialized",
        "account/read",
        "model/list",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(log, { force: true });
    }
  });

  it("validates and forwards a supported opaque reasoning effort", async () => {
    const input = makeInput("reasoning-supported");
    const outcome = await executeCodexReview({
      ...input,
      reasoningVariant: "thinking",
      env: {
        ...input.env,
        MOCK_APP_SERVER_MODEL_LIST_VARIANTS: "thinking",
        MOCK_APP_SERVER_REASONING_VARIANT: "thinking",
      },
    });

    expect(outcome.reviewResult.report).toEqual({ summary: "schema summary", findings: [] });
  });

  it("follows model-list pagination before validating an opaque reasoning effort", async () => {
    const input = makeInput("reasoning-paginated");
    const outcome = await executeCodexReview({
      ...input,
      reasoningVariant: "thinking",
      env: {
        ...input.env,
        MOCK_APP_SERVER_MODEL_LIST_VARIANTS: "thinking",
        MOCK_APP_SERVER_REASONING_VARIANT: "thinking",
      },
    });

    expect(outcome.reviewResult.report).toEqual({ summary: "schema summary", findings: [] });
  });

  it("does not require a pagination cursor after finding the selected model", async () => {
    const input = makeInput("reasoning-supported-no-cursor");
    const outcome = await executeCodexReview({
      ...input,
      reasoningVariant: "thinking",
      env: {
        ...input.env,
        MOCK_APP_SERVER_MODEL_LIST_VARIANTS: "thinking",
        MOCK_APP_SERVER_REASONING_VARIANT: "thinking",
      },
    });

    expect(outcome.reviewResult.report).toEqual({ summary: "schema summary", findings: [] });
  });

  it.each([
    [
      "reasoning-unsupported",
      "high",
      'Codex model "gpt-5-codex" does not advertise reasoning variant "thinking"; continuing with backend default. Advertised variants: "high". Use one of those values, remove the one-review `--reasoning` override, or run `diffowl reasoning --reset` to clear the saved preference.',
    ],
    [
      "reasoning-empty",
      "",
      'Codex model "gpt-5-codex" does not advertise reasoning variant "thinking"; continuing with backend default. This model advertises no selectable reasoning variants. Remove the one-review `--reasoning` override or run `diffowl reasoning --reset` to clear the saved preference.',
    ],
  ] as const)(
    "omits an advertised unsupported reasoning effort for %s",
    async (mode, variants, warning) => {
      const input = makeInput(mode);
      const outcome = await executeCodexReview({
        ...input,
        reasoningVariant: "thinking",
        env: { ...input.env, MOCK_APP_SERVER_MODEL_LIST_VARIANTS: variants },
      });

      expect(outcome.reviewResult.report.diagnostics).toEqual([warning]);
    },
  );

  it.each([
    "reasoning-model-list-error",
    "reasoning-model-list-malformed",
    "reasoning-model-list-timeout",
  ] as const)(
    "forwards an explicit effort when capability validation is unavailable (%s)",
    async (mode) => {
      const input = makeInput(mode);
      const outcome = await executeCodexReview({
        ...input,
        reasoningVariant: "thinking",
        env: { ...input.env, MOCK_APP_SERVER_REASONING_VARIANT: "thinking" },
      });

      expect(outcome.reviewResult.report.diagnostics).toEqual([
        'Codex model "gpt-5-codex" reasoning variant validation was unavailable; forwarding requested variant "thinking" unchanged. If Codex rejects it, remove the one-review `--reasoning` override or run `diffowl reasoning --reset` to clear the saved preference.',
      ]);
      expect(outcome.evidence.close).toMatchObject({ kind: "eof", code: 0 });
    },
  );

  it("exhausts output-schema validation after exactly three turns", async () => {
    const error = await executeCodexReview(makeInput("output-schema-three-invalid", false)).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(SchemaValidationError);
    expect(error).toMatchObject({ attempts: 3 });
    expect(getCodexReviewFailureEvidence(error)).toMatchObject({
      turnIds: ["turn-1", "turn-2", "turn-3"],
      validationAttempts: [
        { turnId: "turn-1", outcome: "retry" },
        { turnId: "turn-2", outcome: "retry" },
        { turnId: "turn-3", outcome: "failed" },
      ],
    });
  });

  it.each(["auth-null", "auth-apikey"])(
    "rejects unsupported account state %s before starting a thread",
    async (mode) => {
      await expect(executeCodexReview(makeInput(mode))).rejects.toMatchObject({
        kind: "authentication",
      });
    },
  );

  it.each(["policy-approval", "policy-sandbox"])(
    "rejects a provider policy mismatch (%s)",
    async (mode) => {
      await expect(executeCodexReview(makeInput(mode))).rejects.toMatchObject({
        kind: "policy-violation",
      });
    },
  );

  it("reports an oversized review input with the provider's limit", async () => {
    await expect(executeCodexReview(makeInput("turn-start-input-too-large"))).rejects.toMatchObject(
      {
        kind: "input-too-large",
        actualChars: 1_108_922,
        maxChars: 1_048_576,
        message: expect.stringMatching(
          /^Review input has 1,108,922 characters; the limit is 1,048,576\./,
        ),
      },
    );
  });

  it("preserves validated failed-turn details", async () => {
    await expect(executeCodexReview(makeInput("turn-failed"))).rejects.toMatchObject({
      kind: "turn-failed",
      turnId: "turn-1",
      errorMessage: "provider failed",
      codexErrorInfo: null,
      additionalDetails: "provider detail",
    });
  });

  it("accepts an empty TurnError message and string error info", async () => {
    await expect(executeCodexReview(makeInput("turn-failed-empty-info"))).rejects.toMatchObject({
      kind: "turn-failed",
      errorMessage: "",
      codexErrorInfo: "other",
      additionalDetails: null,
    });
  });

  it("defaults omitted cache-write usage to zero", async () => {
    const outcome = await executeCodexReview(makeInput("usage-omitted"));
    expect(outcome.reviewResult.usage?.tokens.cache.write).toBe(0);
  });

  it.each([
    ["output-schema", 1, 1],
    ["output-schema-retry", 2, 2],
    ["output-schema-three-invalid", 3, null],
  ] as const)("records attempts and usage for %s", async (mode, attempts, acceptedAttempt) => {
    const telemetry = createReviewExecutionTelemetry();
    const [review] = await Promise.allSettled([
      executeCodexReview({ ...makeInput(mode), onTelemetry: telemetry.record }),
    ]);
    expect(review.status).toBe(acceptedAttempt === null ? "rejected" : "fulfilled");
    expect(telemetry.snapshot().evidence).toMatchObject({
      promptSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      structuredOutput: { attempts, acceptedAttempt },
      // Codex reports a running total, so the last report covers every attempt.
      usage: {
        tokens: {
          input: 100 * attempts,
          output: 200 * attempts,
          reasoning: 19 * attempts,
          cache: { read: 10 * attempts, write: 2 * attempts },
        },
        cost: null,
      },
    });
  });

  it.each([
    [1, { promptSha256: null, structuredOutput: { attempts: null } }],
    [2, { promptSha256: expect.any(String), structuredOutput: { attempts: 1 } }],
  ])("does not count attempt %i when the deadline stops it from being sent", async (last, sent) => {
    const telemetry = createReviewExecutionTelemetry();
    const now = performance.now.bind(performance);
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    try {
      await expect(
        executeCodexReview({
          ...makeInput("output-schema-retry"),
          onTelemetry: (event) => {
            telemetry.record(event);
            if (event.type === "phase" && event.phase === "turn-start" && event.attempt === last)
              elapsed = REVIEW_LIMIT_MS;
          },
        }),
      ).rejects.toMatchObject({ kind: "timeout", phase: "turn/start" });
    } finally {
      clock.mockRestore();
    }
    expect(telemetry.snapshot().evidence).toMatchObject(sent);
  });

  it("leaves usage that Codex omits unknown in evidence", async () => {
    const telemetry = createReviewExecutionTelemetry();
    await executeCodexReview({ ...makeInput("usage-omitted"), onTelemetry: telemetry.record });
    expect(telemetry.snapshot().evidence.usage?.tokens.cache).toEqual({ read: 10, write: null });
  });

  it("hashes both the developer instructions and the user prompt", async () => {
    const promptSha256 = async (overrides: Partial<CodexReviewInput> = {}) => {
      const telemetry = createReviewExecutionTelemetry();
      await executeCodexReview({
        ...makeInput("output-schema"),
        // The fixture only needs to recognize the part of the instructions that stays the same.
        env: {
          MOCK_APP_SERVER_MODE: "output-schema",
          MOCK_APP_SERVER_MODEL: "gpt-5-codex",
          MOCK_APP_SERVER_SYSTEM: agentInstructions.intro,
        },
        ...overrides,
        onTelemetry: telemetry.record,
      });
      return telemetry.snapshot().evidence.promptSha256;
    };
    const [baseline, repeated, otherUser, otherInstructions] = await Promise.all([
      promptSha256(),
      promptSha256(),
      promptSha256({ userPrompt: "another prompt" }),
      promptSha256({ agentInstructions: { ...agentInstructions, guidance: "other guidance" } }),
    ]);
    expect(baseline).toMatch(/^[0-9a-f]{64}$/);
    expect(repeated).toBe(baseline);
    expect(otherUser).not.toBe(baseline);
    expect(otherInstructions).not.toBe(baseline);
  });

  it("records no prompt when the review fails before submitting one", async () => {
    const telemetry = createReviewExecutionTelemetry();
    await expect(
      executeCodexReview({ ...makeInput("auth-null"), onTelemetry: telemetry.record }),
    ).rejects.toMatchObject({ kind: "authentication" });
    expect(telemetry.snapshot().evidence).toEqual(UNKNOWN_REVIEW_EXECUTION_EVIDENCE);
  });

  it("records the latest active-turn model reroute", async () => {
    const outcome = await executeCodexReview(makeInput("model-rerouted"));
    expect(outcome.evidence.effectiveModel).toBe("gpt-5-mini");
    expect(outcome.evidence.events).toContain("received:model/rerouted:gpt-5-mini");
  });

  it("stops a stalled handshake at the review deadline", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-review-handshake-"));
    const log = join(directory, "requests.jsonl");
    const limits = holdTimeLimits();
    const input = makeInput("timeout-thread");
    try {
      const review = executeCodexReview({
        ...input,
        env: { ...input.env, MOCK_APP_SERVER_REQUEST_LOG: log },
      });
      await waitDuring(review, async () =>
        (await readCodexRequestLog(log)).find((request) => request.method === "thread/start"),
      );
      await limits.expire(REVIEW_LIMIT_MS);
      await expect(review).rejects.toMatchObject({ kind: "timeout", phase: "thread/start" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("forwards cancellation to an in-flight App Server request", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-review-in-flight-"));
    const log = join(directory, "requests.jsonl");
    const controller = new AbortController();
    const limits = holdTimeLimits();
    const input = makeInput("hung");
    try {
      const review = executeCodexReview({
        ...input,
        env: { ...input.env, MOCK_APP_SERVER_REQUEST_LOG: log },
        signal: controller.signal,
      });
      await waitDuring(review, async () => (await readCodexRequestLog(log))[0]);
      controller.abort();
      // This server also stays alive after its input closes.
      await limits.expire(CLEANUP_LIMIT_MS);
      await expect(review).rejects.toBeInstanceOf(ReviewCancelledError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("closes directly when cancelled before an active turn", async () => {
    const controller = new AbortController();
    const promise = executeCodexReview({
      ...makeInput("cancel-before"),
      signal: controller.signal,
      onProgress: (event) => {
        if (event.type === "session") controller.abort();
      },
    });
    await expect(promise).rejects.toBeInstanceOf(ReviewCancelledError);
  });

  it("interrupts an active turn before closing on cancellation", async () => {
    const controller = new AbortController();
    const telemetry = createReviewExecutionTelemetry();
    const promise = executeCodexReview({
      ...makeInput("cancel-active"),
      signal: controller.signal,
      onTelemetry: telemetry.record,
      onProgress: (event) => {
        if (event.type === "output") controller.abort();
      },
    });
    await expect(promise).rejects.toMatchObject({
      interruptAcknowledged: true,
      terminalStatus: "interrupted",
      threadId: "thread-1",
      turnId: "turn-1",
      close: { kind: "eof", code: 0 },
      interrupt: {
        deadlineMs: CLEANUP_LIMIT_MS,
        acknowledgementReceived: true,
        acknowledgementDurationMs: expect.any(Number),
        totalDurationMs: expect.any(Number),
        terminalStatus: "interrupted",
      },
    });
    await expect(promise).rejects.toBeInstanceOf(CodexReviewCancelledError);
    // The fixture reports 5 output tokens during the turn and 7 with the interrupt.
    expect(telemetry.snapshot().evidence).toMatchObject({
      promptSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      structuredOutput: { attempts: 1, acceptedAttempt: null },
      usage: { tokens: { input: 100, output: 7 } },
    });
  });

  it("keeps usage reported before Codex exits without acknowledging the interrupt", async () => {
    const controller = new AbortController();
    const telemetry = createReviewExecutionTelemetry();
    await expect(
      executeCodexReview({
        ...makeInput("cancel-active-exits"),
        signal: controller.signal,
        onTelemetry: telemetry.record,
        onProgress: (event) => {
          if (event.type === "output") controller.abort();
        },
      }),
    ).rejects.toBeInstanceOf(AppServerPeerError);
    expect(telemetry.snapshot().evidence.usage?.tokens.output).toBe(7);
  });

  it("interrupts an active turn before reporting a timeout", { timeout: 10_000 }, async () => {
    const directory = await temporaryRepository();
    const limits = holdTimeLimits();
    try {
      const telemetry: ReviewExecutionTelemetryEvent[] = [];
      const error = await executeCodexReview({
        ...makeInput("timeout-active", true, directory),
        onTelemetry: (event) => {
          telemetry.push(event);
          if (event.type === "activity") void limits.expire(REVIEW_LIMIT_MS);
        },
      }).catch((cause: unknown) => cause);
      expect(error).toMatchObject({
        kind: "timeout",
        phase: "turn",
      });
      expect(getCodexReviewFailureEvidence(error)).toMatchObject({
        interrupt: {
          deadlineMs: CLEANUP_LIMIT_MS,
          acknowledgementReceived: true,
          terminalStatus: "interrupted",
        },
        interruptAcknowledged: true,
        terminalStatus: "interrupted",
      });
      expect(telemetry).toEqual(
        expect.arrayContaining([
          { type: "phase", phase: "turn-start", attempt: 1 },
          { type: "activity", activity: "provider" },
        ]),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it(
    "distinguishes a silent provider turn from an active timeout",
    { timeout: 10_000 },
    async () => {
      const directory = await temporaryRepository();
      const limits = holdTimeLimits();
      try {
        const telemetry: ReviewExecutionTelemetryEvent[] = [];
        const error = await executeCodexReview({
          ...makeInput("timeout-silent", true, directory),
          onTelemetry: (event) => {
            telemetry.push(event);
            if (event.type === "phase" && event.phase === "provider-work")
              void limits.expire(REVIEW_LIMIT_MS);
          },
        }).catch((cause: unknown) => cause);
        expect(error).toMatchObject({ kind: "timeout", phase: "turn" });
        expect(telemetry).toEqual(
          expect.arrayContaining([
            { type: "phase", phase: "turn-start", attempt: 1 },
            { type: "phase", phase: "provider-work", attempt: 1 },
          ]),
        );
        expect(telemetry.some((event) => event.type === "activity")).toBe(false);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it(
    "detects a timed-out turn mutation before teardown can restore it",
    { timeout: 10_000 },
    async () => {
      const directory = await temporaryRepository();
      const limits = holdTimeLimits();
      try {
        await expect(
          executeCodexReview({
            ...makeInput("timeout-active-mutates-restores", true, directory),
            // The fixture changes the repository before it reports any activity.
            onTelemetry: (event) => {
              if (event.type === "activity") void limits.expire(REVIEW_LIMIT_MS);
            },
          }),
        ).rejects.toMatchObject({
          kind: "repository-mutated",
          changedPaths: ["codex-mutated.txt"],
        });
      } finally {
        await rm(directory, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    },
  );

  it.each([
    ["policy-cwd", "policy-violation"],
    ["turn-status", "protocol"],
  ])("rejects an invalid response contract (%s)", async (mode, kind) => {
    await expect(executeCodexReview(makeInput(mode))).rejects.toMatchObject({ kind });
  });

  it("accepts an App Server cwd that resolves to the requested repository", async () => {
    const directory = await temporaryRepository();
    const linkRoot = await mkdtemp(join(tmpdir(), "codex-review-link-"));
    const linkedDirectory = join(linkRoot, "repository");
    try {
      await symlink(directory, linkedDirectory, process.platform === "win32" ? "junction" : "dir");
      const outcome = await executeCodexReview(makeInput("canonical-cwd", true, linkedDirectory));
      expect(outcome.evidence.repositoryGuard.kind).toBe("unchanged");
    } finally {
      await Promise.all([
        rm(linkRoot, { recursive: true, force: true }),
        rm(directory, { recursive: true, force: true }),
      ]);
    }
  });

  it("reports an unchanged repository for a real temporary repository", async () => {
    const directory = await temporaryRepository();
    try {
      const outcome = await executeCodexReview(makeInput("repository-unchanged", true, directory));
      expect(outcome.evidence.repositoryGuard).toEqual({
        kind: "unchanged",
        includeIgnoredPaths: false,
        beforeSha256: expect.any(String),
        afterTurnSha256: expect.any(String),
        afterCloseSha256: expect.any(String),
      });
      expect(outcome.evidence.repositoryGuard.beforeSha256).toBe(
        outcome.evidence.repositoryGuard.afterTurnSha256,
      );
      expect(outcome.evidence.repositoryGuard.beforeSha256).toBe(
        outcome.evidence.repositoryGuard.afterCloseSha256,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails when the provider mutates the repository", async () => {
    const directory = await temporaryRepository();
    try {
      const error = await executeCodexReview(
        makeInput("repository-mutates", true, directory),
      ).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(CodexRepositoryMutatedError);
      expect(error).toMatchObject({
        kind: "repository-mutated",
        changedPaths: ["codex-mutated.txt"],
        beforeSha256: expect.any(String),
        afterSha256: expect.any(String),
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("catches a mutation made while the child is closing", async () => {
    const directory = await temporaryRepository();
    try {
      const error = await executeCodexReview(makeInput("teardown-mutates", true, directory)).catch(
        (cause: unknown) => cause,
      );
      expect(error).toBeInstanceOf(CodexRepositoryMutatedError);
      expect(error).toMatchObject({
        kind: "repository-mutated",
        changedPaths: ["codex-mutated-on-close.txt"],
      });
      expect(getCodexReviewFailureEvidence(error)).toMatchObject({
        repositoryStatus: "changed",
        repositoryBeforeSha256: expect.any(String),
        repositoryAfterTurnSha256: expect.any(String),
        repositoryAfterCloseSha256: expect.any(String),
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // Windows ends a signalled child without a signal name, so only POSIX can tell these apart.
  it.skipIf(process.platform === "win32").each([
    ["hang-shutdown", { kind: "sigterm", code: null, signal: "SIGTERM" }, "SIGTERM"],
    ["hang-shutdown-handle-term", { kind: "sigterm", code: 0, signal: null }, "SIGTERM"],
    ["hang-shutdown-ignore-term", { kind: "sigkill", code: null, signal: "SIGKILL" }, "SIGKILL"],
    ["fail-shutdown", { kind: "eof", code: 1, signal: null }, "code 1"],
  ])("keeps a validated review when the child ends with %s", async (shutdown, close, ending) => {
    const input = makeInput("output-schema");
    const limits = holdTimeLimits();
    const warnings: string[] = [];
    const review = executeCodexReview({
      ...input,
      env: { ...input.env, MOCK_CLI_MODE: shutdown },
      onWarning: (message) => warnings.push(message),
    });
    // The first limit waits for the child to exit by itself, the second for SIGTERM to work.
    if (shutdown.startsWith("hang")) await limits.expire(CLEANUP_LIMIT_MS);
    if (shutdown === "hang-shutdown-ignore-term") await limits.expire(CLEANUP_LIMIT_MS);
    const outcome = await review;

    expect(outcome.reviewResult.report).toMatchObject({ summary: "schema summary", findings: [] });
    expect(outcome.reviewResult.report.diagnostics).toEqual([expect.stringContaining(ending)]);
    expect(warnings).toEqual(outcome.reviewResult.report.diagnostics);
    expect(outcome.evidence).toMatchObject({ close, pidAliveAfterClose: false });
  });

  it("rejects a validated review when a forced shutdown changed the repository", async () => {
    const directory = await temporaryRepository();
    try {
      const input = makeInput("teardown-mutates", true, directory);
      const limits = holdTimeLimits();
      const warnings: string[] = [];
      const review = executeCodexReview({
        ...input,
        env: { ...input.env, MOCK_CLI_MODE: "hang-shutdown" },
        onWarning: (message) => warnings.push(message),
      });
      await waitDuring(review, () => readFile(join(directory, "codex-mutated-on-close.txt")));
      await limits.expire(CLEANUP_LIMIT_MS);
      await expect(review).rejects.toMatchObject({
        kind: "repository-mutated",
        changedPaths: ["codex-mutated-on-close.txt"],
      });
      expect(warnings).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a validated review when the server breaks protocol before shutdown", async () => {
    const input = makeInput("output-schema");
    await expect(
      executeCodexReview({
        ...input,
        env: { ...input.env, MOCK_CLI_MODE: "request-after-turn" },
      }),
    ).rejects.toMatchObject({ kind: "teardown-failed" });
  });

  it("preserves interrupt evidence when cancellation also mutates the repository", async () => {
    const directory = await temporaryRepository();
    const controller = new AbortController();
    try {
      const error = await executeCodexReview({
        ...makeInput("cancel-active-mutates", true, directory),
        signal: controller.signal,
        onProgress: (event) => {
          if (event.type === "output") controller.abort();
        },
      }).catch((cause: unknown) => cause);
      expect(error).toMatchObject({ kind: "repository-mutated" });
      expect(getCodexReviewFailureEvidence(error)).toMatchObject({
        interrupt: {
          deadlineMs: CLEANUP_LIMIT_MS,
          acknowledgementReceived: true,
          terminalStatus: "interrupted",
        },
        interruptAcknowledged: true,
        terminalStatus: "interrupted",
        repositoryStatus: "changed",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["turn-start-mutates", "turn-failed-mutates"])(
    "makes repository mutation primary for %s",
    async (mode) => {
      const directory = await temporaryRepository();
      try {
        await expect(executeCodexReview(makeInput(mode, true, directory))).rejects.toMatchObject({
          kind: "repository-mutated",
          changedPaths: ["codex-mutated.txt"],
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("turns an escalated cancellation close into teardown-failed", async () => {
    const controller = new AbortController();
    const limits = holdTimeLimits();
    const promise = executeCodexReview({
      ...makeInput("cancel-active-hung"),
      // Short, so that expiring the cleanup limit can only end the wait for the child to exit.
      interruptTimeoutMs: 30_000,
      signal: controller.signal,
      onProgress: (event) => {
        if (event.type === "output") controller.abort();
      },
    });
    await limits.expire(CLEANUP_LIMIT_MS);
    await expect(promise).rejects.toMatchObject({ kind: "teardown-failed" });
  });

  it.skipIf(process.platform === "win32")(
    "preserves a rejected close as the primary cancellation failure",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "codex-review-close-rejection-"));
      const pidFile = join(directory, "descendant.pid");
      const controller = new AbortController();
      const repo = await temporaryRepository();
      const input = makeInput("cancel-active-close-rejects", true, repo);
      try {
        const error = await executeCodexReview({
          ...input,
          env: { ...input.env, MOCK_CLI_PID_FILE: pidFile },
          signal: controller.signal,
          closeTimeoutMs: 60,
          onProgress: (event) => {
            if (event.type === "output") controller.abort();
          },
        }).catch((cause: unknown) => cause);

        expect(error).toBeInstanceOf(CodexTeardownError);
        expect(error).toMatchObject({
          kind: "teardown-failed",
          close: null,
          cause: { kind: "process" },
        });
      } finally {
        const rawPid = await readFile(pidFile, "utf8").catch(() => undefined);
        const pid = rawPid === undefined ? Number.NaN : Number(rawPid.trim());
        if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // The descendant may already have exited.
          }
        }
        await rm(repo, { recursive: true, force: true });
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});

/** Makes every PID look alive, because a test cannot make the system reuse a chosen one. */
function reusePids(): void {
  const kill = process.kill.bind(process);
  const spy = vi
    .spyOn(process, "kill")
    .mockImplementation((pid, signal) => signal === 0 || kill(pid, signal));
  onTestFinished(() => spy.mockRestore());
}

function makeInput(
  mode: string,
  withSystemPrompt = true,
  directory = process.cwd(),
): Parameters<typeof executeCodexReview>[0] {
  const env = {
    MOCK_APP_SERVER_MODE: mode,
    MOCK_APP_SERVER_MODEL: "gpt-5-codex",
    MOCK_APP_SERVER_USER: userPrompt,
    OPENAI_API_KEY: "fake-openai-key",
    CODEX_API_KEY: "fake-codex-key",
  };
  if (withSystemPrompt) {
    Object.assign(env, {
      MOCK_APP_SERVER_SYSTEM: renderReviewAgentPrompt("native-json", agentInstructions),
    });
  }
  const input = {
    target: { kind: "staged" },
    directory,
    config,
    depth: "default",
    userPrompt,
    executable: process.execPath,
    args: [fixture],
    env,
    model: "gpt-5-codex",
    timeoutMs: REVIEW_LIMIT_MS,
    closeTimeoutMs: CLEANUP_LIMIT_MS,
    interruptTimeoutMs: CLEANUP_LIMIT_MS,
    includeIgnoredRepositoryPaths: false,
  } satisfies Parameters<typeof executeCodexReview>[0];
  if (withSystemPrompt) Object.assign(input, { agentInstructions });
  return input;
}

async function temporaryRepository(): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "codex-review-repository-")));
  await execa("git", ["init", "-q"], { cwd: directory });
  await execa("git", ["config", "user.email", "test@example.com"], { cwd: directory });
  await execa("git", ["config", "user.name", "Test"], { cwd: directory });
  await writeFile(join(directory, "tracked.txt"), "tracked\n");
  await execa("git", ["add", "tracked.txt"], { cwd: directory });
  await execa("git", ["commit", "-q", "-m", "initial"], { cwd: directory });
  return directory;
}
