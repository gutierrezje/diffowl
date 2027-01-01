import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openStagedIndex } from "../git/diff.js";
import { loadReviewSnapshot } from "../review/context.js";
import { SCHEMA_VALIDATION_MAX_ATTEMPTS } from "../review/document.js";
import { ReviewCancelledError, ReviewTimeoutError } from "../review/errors.js";
import type { DiffOwlConfig } from "../config.js";
import { CLEANUP_LIMIT_MS, holdTimeLimits, REVIEW_LIMIT_MS } from "../test/time-limits.js";
import { createCursorReviewExecutor } from "./executor.js";
import {
  SdkLogEntrySchema,
  type Script,
  type ScriptedEvent,
  type ScriptedTurn,
  type SdkLogEntry,
} from "./fixtures/scripted-sdk.js";

// These tests run the production worker.ts unmodified: IPC, the SDK turn loop,
// bounded repair, tool policy, cancellation, and disposal. Only the `@cursor/sdk`
// import is replaced, at bundle time, by a scripted offline stand-in. The
// executor.test.ts suite covers the parent's process contract with a synthetic worker.
const sdkStandIn = fileURLToPath(new URL("./fixtures/scripted-sdk.ts", import.meta.url));
const workerSource = fileURLToPath(new URL("./worker.ts", import.meta.url));
const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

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

const validReview = (summary: string): string =>
  `FINAL_REVIEW_JSON\n${JSON.stringify({ summary, findings: [] })}`;
const invalidReview = "I reviewed the change and it looks fine.";
const finish = (
  result: string,
  options: { usage?: { inputTokens: number; outputTokens: number }; events?: ScriptedEvent[] } = {},
): ScriptedTurn => ({
  events: options.events ?? [],
  outcome: {
    status: "finished",
    result,
    model: "composer-2.5",
    usage: options.usage ?? { inputTokens: 10, outputTokens: 5 },
  },
});
const hang = (...events: ScriptedEvent[]): ScriptedTurn => ({
  events,
  outcome: { status: "hang" },
});

let bundleDirectory: string;
let workerBundle: string;

beforeAll(async () => {
  // Inside node_modules so the worker resolves external packages like the shipped one.
  const cache = join(repositoryRoot, "node_modules", ".cache");
  await mkdir(cache, { recursive: true });
  bundleDirectory = await mkdtemp(join(cache, "diffowl-cursor-worker-"));
  await build({
    entry: { worker: workerSource },
    format: ["esm"],
    target: "node22",
    outDir: bundleDirectory,
    dts: false,
    silent: true,
    // Bundled CommonJS packages need require(), as in tsup.config.ts.
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
    // Ignore tsup.config.ts: the test bundle must not depend on the shipped build settings.
    config: false,
    noExternal: ["@cursor/sdk"],
    esbuildPlugins: [
      {
        name: "scripted-agent",
        setup(builder) {
          builder.onResolve({ filter: /^@cursor\/sdk$/ }, ({ importer, path }) =>
            importer === sdkStandIn ? { path, external: true } : { path: sdkStandIn },
          );
        },
      },
    ],
  });
  workerBundle = join(bundleDirectory, "worker.js");
}, 60_000);

afterAll(async () => {
  await rm(bundleDirectory, { recursive: true, force: true });
});

describe("Cursor SDK worker lifecycle", () => {
  it.each([
    ["sol", "gpt-6.10-sol"],
    ["fable", "claude-fable-5-2"],
    ["neon", "gemini-4-neon"],
    ["composer", "composer-2.5"],
  ])(
    "resolves %s once before creating an SDK agent, including repairs",
    async (model, expected) => {
      const run = await runScenario(
        {
          catalog: [
            "gpt-6.10-sol",
            "gpt-6.9-sol",
            "gpt-7-sol-preview",
            "claude-fable-5-2",
            "claude-fable-5",
            "gemini-4-neon",
            "composer-2.5",
          ],
          turns: [finish(invalidReview), finish(validReview("repaired"))],
        },
        { model },
      );
      expect(run.error).toBeUndefined();
      expect(ops(run.log)).toEqual(["list", "create", "send", "send", "dispose"]);
      expect(run.log[1]).toMatchObject({ model: expected });
      expect(run.execution?.effectiveModel).toBe("composer-2.5");
    },
  );

  it("refuses a cross-provider name collision before creating a Cursor agent", async () => {
    const run = await runScenario(
      { catalog: ["gpt-7-spark", "gemini-4-spark"], turns: [] },
      { model: "spark" },
    );
    expect(run.error).toMatchObject({ message: expect.stringContaining("ambiguous") });
    expect(ops(run.log)).toEqual(["list"]);
  });

  it("can still use an explicit model ID during a catalog outage", async () => {
    const run = await runScenario({
      catalogError: "catalog offline",
      turns: [finish(validReview("ok"))],
    });
    expect(run.error).toBeUndefined();
    expect(run.log[1]).toMatchObject({ op: "create", model: "composer-2.5" });
    expect(run.execution?.review.report.summary).toBe("ok");
  });

  it.each([{ model: "grok" }, { model: "grok-4.7", reasoningVariant: "high" }])(
    "requires the catalog before choosing an alias or effort for $model",
    async (options) => {
      const run = await runScenario({ catalogError: "catalog offline", turns: [] }, options);
      expect(run.error).toMatchObject({ message: "catalog offline" });
      expect(ops(run.log)).toEqual(["list"]);
    },
  );

  it("accepts a valid first document and applies the read-only SDK policy", async () => {
    const run = await runScenario({ turns: [finish(validReview("first"))] });

    expect(run.error).toBeUndefined();
    expect(run.execution?.review.report.summary).toBe("first");
    expect(run.execution?.effectiveModel).toBe("composer-2.5");
    expect(sends(run.log)[0]).not.toContain("Some files were omitted");
    expect(ops(run.log)).toEqual(["list", "create", "send", "dispose"]);
    expect(run.log[1]).toEqual({
      op: "create",
      model: "composer-2.5",
      tools: ["read", "grep", "glob", "ls"],
      disallowedTools: ["shell", "mcp", "task"],
      mcpServers: [],
      settingSources: [],
      enableAgentRetries: false,
    });
  });

  it("only mounts eligible, staged source files, read-only, even with an unstaged fix", async () => {
    const run = await runScenario({ inspectFiles: true, turns: [finish(validReview("ok"))] });
    expect(run.error).toBeUndefined();
    expect(sends(run.log)[0]).toContain("filtered, size-limited Git snapshot");
    expect(sends(run.log)[0]).toContain("do not prove absence");
    expect(run.log).toContainEqual({
      op: "files",
      paths: ["/repo/alias.ts", "/repo/seed.ts"],
      seed: "staged\n",
      matches: ["/repo/alias.ts", "/repo/seed.ts"],
      glob: ["/repo/alias.ts", "/repo/seed.ts"],
      hostVisible: false,
      writable: false,
    });
  });

  it("prioritizes the staged change within the worker's 8 MiB snapshot budget", async () => {
    const run = await runScenario(
      { inspectFiles: true, turns: [finish(validReview("ok"))] },
      { largeSnapshot: true },
    );
    expect(run.error).toBeUndefined();
    const files = run.log.find((entry) => entry.op === "files");
    expect(files?.seed).toBe("staged\n");
    expect(sends(run.log)[0]).toContain("Some files were omitted");
    // The changed blob and its alias leave room for 15 distinct 512 KiB blobs.
    expect(files?.paths.filter((path) => path.startsWith("/repo/0"))).toHaveLength(15);
  });

  it("rejects even a read in shallow mode", async () => {
    const run = await runScenario(
      { turns: [hang({ type: "tool_call", name: "read", status: "running" })] },
      { depth: "shallow" },
    );
    expect(run.log[1]).toMatchObject({ tools: [] });
    expect(sends(run.log)[0]).not.toContain("filtered, size-limited Git snapshot");
    expect(run.error).toMatchObject({ category: "policy" });
  });

  it("uses the catalog alias and effort for the agent throughout validation repairs", async () => {
    const run = await runScenario(
      {
        catalog: [
          {
            id: "grok-4.7",
            aliases: ["latest"],
            parameters: [{ id: "effort", values: [{ value: "high" }, { value: "low" }] }],
          },
        ],
        turns: [finish(invalidReview), finish(validReview("repaired"))],
      },
      { model: "latest", reasoningVariant: "high" },
    );
    expect(run.error).toBeUndefined();
    expect(run.warnings).toEqual([]);
    expect(ops(run.log)).toEqual(["list", "create", "send", "send", "dispose"]);
    expect(run.log[1]).toMatchObject({
      model: "grok-4.7",
      params: [{ id: "effort", value: "high" }],
    });
  });

  it("forwards a warning when the catalog has no matching effort", async () => {
    const run = await runScenario(
      { turns: [finish(validReview("ok"))] },
      { reasoningVariant: "high" },
    );
    expect(run.error).toBeUndefined();
    expect(run.warnings).toEqual([expect.stringContaining("high")]);
  });

  it("repairs an invalid document with a bounded retry and aggregates usage", async () => {
    const run = await runScenario({
      turns: [
        finish(invalidReview),
        finish(validReview("repaired"), { usage: { inputTokens: 7, outputTokens: 3 } }),
      ],
    });

    expect(run.error).toBeUndefined();
    expect(run.execution?.review.report.summary).toBe("repaired");
    expect(run.validations).toEqual(["retry", "accepted"]);
    expect(ops(run.log)).toEqual(["list", "create", "send", "send", "dispose"]);
    expect(sends(run.log)[1]).toContain("failed schema validation");
    expect(run.execution?.review.usage?.tokens).toMatchObject({ input: 17, output: 8 });
  });

  it("stops retrying at the validation bound and still disposes", async () => {
    // A valid document is scripted after the bound; reaching it would mean an unbounded loop.
    const invalid = Array.from({ length: SCHEMA_VALIDATION_MAX_ATTEMPTS }, () =>
      finish(invalidReview),
    );
    const run = await runScenario({ turns: [...invalid, finish(validReview("too late"))] });

    expect(run.execution).toBeUndefined();
    expect(run.error).toMatchObject({ category: "validation" });
    expect(run.validations).toEqual(["retry", "retry", "failed"]);
    expect(sends(run.log)).toHaveLength(SCHEMA_VALIDATION_MAX_ATTEMPTS);
    expect(ops(run.log).at(-1)).toBe("dispose");
  });

  it("does not retry a provider failure", async () => {
    const run = await runScenario({
      turns: [
        { outcome: { status: "error", message: "upstream exploded" } },
        finish(validReview("unused")),
      ],
    });

    expect(run.error).toMatchObject({
      category: "provider",
      message: expect.stringContaining("upstream exploded"),
    });
    expect(sends(run.log)).toHaveLength(1);
    expect(ops(run.log).at(-1)).toBe("dispose");
  });

  it("forwards assistant output and allowed read-only tool activity", async () => {
    const run = await runScenario({
      turns: [
        finish(validReview("ok"), {
          events: [
            { type: "assistant" },
            { type: "summary" },
            { type: "tool_call", name: "grep", status: "completed" },
          ],
        }),
      ],
    });

    expect(run.error).toBeUndefined();
    expect(run.tools).toEqual(["grep"]);
    expect(run.activities).toEqual(["provider", "provider", "tool"]);
  });

  it.each<[string, ScriptedEvent]>([
    ["a write-capable tool", { type: "tool_call", name: "shell", status: "running" }],
    ["a host interaction request", { type: "request" }],
    ["a subagent task", { type: "task" }],
  ])("rejects %s, cancels the run, and disposes", async (_label, event) => {
    const run = await runScenario({
      turns: [finish(validReview("unsafe"), { events: [event] })],
    });

    expect(run.execution).toBeUndefined();
    expect(run.error).toMatchObject({ category: "policy" });
    expect(ops(run.log)).toEqual(["list", "create", "send", "cancel", "dispose"]);
  });

  it.each(["cancel", "dispose"] as const)(
    "cancels only once when IPC closes at %s during policy cleanup",
    async (disconnectAt) => {
      const run = await runScenario({ turns: [hang({ type: "request" })], disconnectAt });

      // The closed channel cannot deliver the policy error to the parent.
      expect(run.error).toMatchObject({ category: "protocol" });
      expect(ops(run.log)).toEqual(["list", "create", "send", "cancel", "dispose"]);
    },
  );

  it("cancels the returned run when IPC closes while send is pending", async () => {
    const run = await runScenario({ turns: [hang()], disconnectAt: "send" });

    expect(run.error).toMatchObject({ category: "protocol" });
    expect(ops(run.log)).toEqual(["list", "create", "send", "cancel", "dispose"]);
  });

  it("keeps the policy error when both cancellation and disposal fail", async () => {
    const run = await runScenario({
      turns: [hang({ type: "request" })],
      cancelError: "cancel broke",
      disposeError: "dispose broke",
    });

    expect(run.error).toMatchObject({
      category: "policy",
      message: "Cursor attempted unsupported request interaction.",
    });
    expect(ops(run.log)).toEqual(["list", "create", "send", "cancel", "dispose"]);
  });

  it("waits for cancellation even when the turn ends first", async () => {
    const controller = new AbortController();
    const run = await runScenario(
      { turns: [hang({ type: "tool_call", name: "read", status: "running" })], deferCancel: true },
      { signal: controller.signal, onTool: () => controller.abort() },
    );

    expect(run.error).toBeInstanceOf(ReviewCancelledError);
    expect(ops(run.log)).toEqual(["list", "create", "send", "cancel", "cancelled", "dispose"]);
  });

  it("cancels an in-flight turn and disposes the agent", { timeout: 20_000 }, async () => {
    const controller = new AbortController();
    const run = await runScenario(
      { turns: [hang({ type: "tool_call", name: "read", status: "running" })] },
      { signal: controller.signal, onTool: () => controller.abort() },
    );

    expect(run.error).toBeInstanceOf(ReviewCancelledError);
    expect(ops(run.log)).toEqual(["list", "create", "send", "cancel", "dispose"]);
  });

  it(
    "cancels an in-flight turn at the review deadline and disposes the agent",
    { timeout: 20_000 },
    async () => {
      const limits = holdTimeLimits();
      const run = await runScenario(
        { turns: [hang({ type: "tool_call", name: "read", status: "running" })] },
        { onTool: () => void limits.expire(REVIEW_LIMIT_MS) },
      );

      expect(run.error).toBeInstanceOf(ReviewTimeoutError);
      expect(ops(run.log)).toEqual(["list", "create", "send", "cancel", "dispose"]);
    },
  );

  it("disposes the agent when send fails", async () => {
    const run = await runScenario({ turns: [], sendError: "send refused" });

    expect(run.error).toMatchObject({ category: "provider" });
    expect(ops(run.log)).toEqual(["list", "create", "send", "dispose"]);
  });

  it("reports agent creation failure without a dispose", async () => {
    const run = await runScenario({ turns: [], createError: "create refused" });

    expect(run.error).toMatchObject({ category: "provider" });
    expect(ops(run.log)).toEqual(["list", "create"]);
  });

  it("fails the review when disposal fails after a valid document", async () => {
    const run = await runScenario({
      turns: [finish(validReview("unsafe to accept"))],
      disposeError: "dispose broke",
    });

    expect(run.execution).toBeUndefined();
    expect(run.error).toMatchObject({
      category: "teardown",
      message: expect.stringContaining("dispose broke"),
    });
  });

  it("keeps the primary failure when disposal also fails", async () => {
    const run = await runScenario({
      turns: [{ outcome: { status: "error", message: "upstream exploded" } }],
      disposeError: "dispose broke",
    });

    expect(run.error).toMatchObject({ category: "provider" });
    expect(ops(run.log).at(-1)).toBe("dispose");
  });
});

type RunOptions = {
  largeSnapshot?: boolean;
  model?: string;
  depth?: "shallow" | "default";
  reasoningVariant?: string;
  signal?: AbortSignal;
  onTool?: () => void;
};

async function runScenario(script: Omit<Script, "logPath">, options: RunOptions = {}) {
  const scratch = await mkdtemp(join(tmpdir(), "diffowl-cursor-worker-"));
  const logPath = join(scratch, "sdk.jsonl");
  const scriptPath = join(scratch, "script.json");
  const directory = join(scratch, "repository");
  let index: Awaited<ReturnType<typeof openStagedIndex>> | undefined;
  try {
    await mkdir(directory);
    await execa("git", ["init", "--quiet", directory]);
    if (options.largeSnapshot) {
      for (let i = 0; i < 16; i++) {
        await writeFile(join(directory, `0-${i}.ts`), String(i).padEnd(512 * 1024, "x"));
      }
      await execa("git", ["add", "."], { cwd: directory });
      await execa("git", ["commit", "--quiet", "-m", "base"], { cwd: directory });
    }
    await writeFile(join(directory, "seed.ts"), "staged\n");
    if (script.inspectFiles) {
      for (const path of [
        "alias.ts",
        ".private.ts",
        "credentials.ts",
        "excluded.ts",
        "binary.ts",
        "notes.txt",
      ]) {
        await writeFile(join(directory, path), path === "binary.ts" ? "a\0b" : "staged\n");
      }
    }
    await execa("git", ["add", "."], { cwd: directory });
    if (script.inspectFiles) {
      const link = await execa("git", ["hash-object", "-w", "--stdin"], {
        cwd: directory,
        input: "../outside.ts",
      });
      await execa(
        "git",
        ["update-index", "--add", "--cacheinfo", `120000,${link.stdout},link.ts`],
        { cwd: directory },
      );
      await writeFile(join(scratch, "outside.ts"), "outside\n");
    }
    index = await openStagedIndex(directory);
    const snapshot = await loadReviewSnapshot(
      directory,
      { kind: "staged" },
      { indexFile: index.path },
    );
    await writeFile(join(directory, "seed.ts"), "unstaged\n");
    await writeFile(join(directory, "untracked.ts"), "untracked\n");
    await writeFile(scriptPath, JSON.stringify({ ...script, logPath }));
    await writeFile(logPath, "");
    const executor = createCursorReviewExecutor({
      model: options.model ?? "composer-2.5",
      reasoningVariant: options.reasoningVariant,
      closeTimeoutMs: CLEANUP_LIMIT_MS,
      command: { executable: process.execPath, prefixArgs: [workerBundle, scriptPath] },
    });
    const validations: string[] = [];
    const warnings: string[] = [];
    const tools: string[] = [];
    const activities: string[] = [];
    let execution: Awaited<ReturnType<typeof executor.execute>> | undefined;
    let error: unknown;
    const review: Parameters<typeof executor.execute>[0]["review"] = {
      target: { kind: "staged" },
      directory,
      config: { ...config, exclude: ["excluded.ts"] },
      changedFiles: ["seed.ts"],
      depth: options.depth ?? "default",
      onProgress: (event) => {
        if (event.type !== "tool") return;
        tools.push(event.tool);
        options.onTool?.();
      },
    };
    if (options.signal) review.signal = options.signal;
    try {
      execution = await executor.execute({
        review,
        snapshot,
        onWarning: (warning) => warnings.push(warning),
        onTelemetry: (event) => {
          if (event.type === "validation") validations.push(event.outcome);
          if (event.type === "activity") activities.push(event.activity);
        },
      });
    } catch (caught) {
      error = caught;
    }
    const log = (await readFile(logPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => SdkLogEntrySchema.parse(JSON.parse(line)));
    return { execution, error, log, validations, tools, activities, warnings };
  } finally {
    await index?.dispose();
    await rm(scratch, { recursive: true, force: true });
  }
}

function ops(log: SdkLogEntry[]): string[] {
  return log.map((entry) => entry.op);
}

function sends(log: SdkLogEntry[]): string[] {
  return log.flatMap((entry) => (entry.op === "send" ? [entry.prompt] : []));
}
