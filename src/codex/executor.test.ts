import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ReviewCancelledError } from "../review/errors.js";
import type { DiffOwlConfig } from "../config.js";
import { createReviewExecutionTelemetry } from "../review/execution-telemetry.js";
import packageJson from "../../package.json" with { type: "json" };
import {
  CLEANUP_LIMIT_MS,
  holdTimeLimits,
  REVIEW_LIMIT_MS,
  waitDuring,
} from "../test/time-limits.js";
import { createCodexReviewExecutor } from "./executor.js";
import { readHungGenerator } from "./test-support.js";

const cliFixture = fileURLToPath(new URL("./fixtures/mock-codex-cli.mjs", import.meta.url));

const config: DiffOwlConfig = {
  server: { port: 4096, auto_start: false },
  context: { depth: "default" },
  retention: { hook_log_kb: 1024, failed_execution_days: 14, failed_execution_limit: 200 },
  gate: { fail_on_findings: false },
  publish: { attribution: true },
  timeout: REVIEW_LIMIT_MS / 1_000,
  min_confidence: "medium",
  include: ["**/*"],
  exclude: [],
  rules: [],
  focus: [],
  skip_doc_only: false,
  verbose: false,
};

describe("createCodexReviewExecutor", () => {
  it("checks compatibility and waits for clean shutdown after a native-schema review", async () => {
    const statuses: string[] = [];
    const telemetry = createReviewExecutionTelemetry();
    const executor = createCodexReviewExecutor({
      command: {
        executable: process.execPath,
        prefixArgs: [cliFixture],
        env: {
          MOCK_CLI_MODE: "slow-shutdown",
          MOCK_APP_SERVER_MODE: "output-schema-default",
          MOCK_APP_SERVER_MODEL: "gpt-5-codex",
          MOCK_APP_SERVER_REASONING_VARIANT: "thinking",
          MOCK_APP_SERVER_USER: "review this change",
          OPENAI_API_KEY: "must-not-cross-the-child-boundary",
        },
      },
      model: "gpt-5-codex",
      reasoningVariant: "thinking",
      protocolTimeoutMs: CLEANUP_LIMIT_MS,
      interruptTimeoutMs: CLEANUP_LIMIT_MS,
    });

    const execution = await executor.execute({
      review: {
        target: { kind: "staged" },
        directory: process.cwd(),
        config,
        depth: "default",
        userPrompt: "review this change",
      },
      onStatus: (status) => statuses.push(status),
      onTelemetry: telemetry.record,
    });

    expect(execution.review).toMatchObject({
      report: { summary: "schema summary", findings: [] },
      sessionId: "thread-1",
    });
    expect(statuses).toEqual([
      "Checking Codex compatibility...",
      "Reviewing changes with Codex...",
    ]);
    expect(execution.timings).toEqual([
      expect.objectContaining({
        phase: "protocol-check",
        label: "Codex protocol compatibility",
      }),
      expect.objectContaining({ phase: "review-run", label: "Codex review run" }),
    ]);
    expect(telemetry.snapshot().evidence).toMatchObject({
      runtimeVersion: "0.147.0",
      adapterVersion: packageJson.version,
      structuredOutput: { attempts: 1, acceptedAttempt: 1 },
    });
  });

  it("keeps the versions it observed when the compatibility check then fails", async () => {
    const telemetry = createReviewExecutionTelemetry();
    const executor = createCodexReviewExecutor({
      command: {
        executable: process.execPath,
        prefixArgs: [cliFixture],
        env: { MOCK_CLI_MODE: "fail-generate" },
      },
      model: "gpt-5-codex",
      protocolTimeoutMs: 10_000,
    });

    await expect(
      executor.execute({
        review: { target: { kind: "staged" }, directory: process.cwd(), config, depth: "default" },
        onTelemetry: telemetry.record,
      }),
    ).rejects.toMatchObject({ kind: "generation-failed" });

    expect(telemetry.snapshot().evidence).toEqual({
      runtimeVersion: "0.147.0",
      adapterVersion: packageJson.version,
      promptSha256: null,
      policySha256: null,
      structuredOutput: { attempts: 0, acceptedAttempt: null },
      usage: null,
    });
  });

  it("stops before App Server startup when compatibility fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "diffowl-codex-executor-"));
    const commandLog = join(directory, "commands.log");
    try {
      const executor = createCodexReviewExecutor({
        command: {
          executable: process.execPath,
          prefixArgs: [cliFixture],
          env: {
            MOCK_CLI_MODE: "invalid-version",
            MOCK_CLI_COMMAND_LOG: commandLog,
          },
        },
        model: "gpt-5-codex",
        protocolTimeoutMs: CLEANUP_LIMIT_MS,
        interruptTimeoutMs: CLEANUP_LIMIT_MS,
        closeTimeoutMs: CLEANUP_LIMIT_MS,
      });

      await expect(
        executor.execute({
          review: {
            target: { kind: "staged" },
            directory: process.cwd(),
            config,
            depth: "default",
          },
        }),
      ).rejects.toMatchObject({ kind: "protocol-incompatible" });

      expect((await readFile(commandLog, "utf8")).trim().split("\n")).toEqual(["--version"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("honors cancellation before starting compatibility subprocesses", async () => {
    const directory = await mkdtemp(join(tmpdir(), "diffowl-codex-executor-cancelled-"));
    const commandLog = join(directory, "commands.log");
    const controller = new AbortController();
    controller.abort();
    try {
      const executor = createCodexReviewExecutor({
        command: {
          executable: process.execPath,
          prefixArgs: [cliFixture],
          env: { MOCK_CLI_COMMAND_LOG: commandLog },
        },
        model: "gpt-5-codex",
        protocolTimeoutMs: CLEANUP_LIMIT_MS,
        interruptTimeoutMs: CLEANUP_LIMIT_MS,
        closeTimeoutMs: CLEANUP_LIMIT_MS,
      });

      await expect(
        executor.execute({
          review: {
            target: { kind: "staged" },
            directory: process.cwd(),
            config,
            depth: "default",
            signal: controller.signal,
          },
        }),
      ).rejects.toBeInstanceOf(ReviewCancelledError);
      await expect(access(commandLog)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("bounds compatibility checking by the configured review timeout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "diffowl-codex-executor-bound-"));
    const commandLog = join(directory, "commands.log");
    const limits = holdTimeLimits();
    try {
      const executor = createCodexReviewExecutor({
        command: {
          executable: process.execPath,
          prefixArgs: [cliFixture],
          env: { MOCK_CLI_MODE: "hang-generate", MOCK_CLI_COMMAND_LOG: commandLog },
        },
        model: "gpt-5-codex",
        // Longer than the review limit, so only the review limit can end the check.
        protocolTimeoutMs: CLEANUP_LIMIT_MS,
      });
      const execution = executor.execute({
        review: { target: { kind: "staged" }, directory: process.cwd(), config, depth: "default" },
      });
      await waitDuring(execution, () => readHungGenerator(commandLog));
      await limits.expire(REVIEW_LIMIT_MS);
      await expect(execution).rejects.toMatchObject({ kind: "timeout", phase: "generate-ts" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it(
    "does not start App Server when the shared budget expires before review startup",
    { timeout: 10_000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "diffowl-codex-executor-deadline-"));
      const commandLog = join(directory, "commands.log");
      let currentTime = 1_000;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => currentTime);
      try {
        const executor = createCodexReviewExecutor({
          command: {
            executable: process.execPath,
            prefixArgs: [cliFixture],
            env: {
              MOCK_APP_SERVER_MODE: "output-schema-default",
              MOCK_APP_SERVER_MODEL: "gpt-5-codex",
              MOCK_CLI_COMMAND_LOG: commandLog,
            },
          },
          model: "gpt-5-codex",
          protocolTimeoutMs: CLEANUP_LIMIT_MS,
          interruptTimeoutMs: CLEANUP_LIMIT_MS,
          closeTimeoutMs: CLEANUP_LIMIT_MS,
        });

        await expect(
          executor.execute({
            review: {
              target: { kind: "staged" },
              directory: process.cwd(),
              config,
              depth: "default",
            },
            onStatus: (status) => {
              if (status === "Reviewing changes with Codex...") {
                currentTime = 1_001 + REVIEW_LIMIT_MS;
              }
            },
          }),
        ).rejects.toMatchObject({ kind: "timeout", phase: "review-startup" });

        expect((await readFile(commandLog, "utf8")).trim().split("\n")).toEqual([
          "--version",
          expect.stringMatching(/^app-server generate-ts --out /),
          expect.stringMatching(/^app-server generate-json-schema --out /),
        ]);
      } finally {
        clock.mockRestore();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
