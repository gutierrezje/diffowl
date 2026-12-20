import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { buffer } from "node:stream/consumers";
import { execa } from "execa";
import { z } from "zod";
import { captureRepositoryState, compareRepositoryStates } from "../codex/repository-guard.js";
import { PREFERENCES_FILENAME } from "../review-preference.js";
import { reviewersPath } from "../reviewers.js";
import {
  decideReviewAttempt,
  REVIEW_DOCUMENT_OUTPUT_SCHEMA,
  validateReviewDocument,
} from "../review/document.js";
import {
  ReviewCancelledError,
  ReviewInputTooLargeError,
  ReviewTimeoutError,
} from "../review/errors.js";
import { REVIEW_INPUT_LIMIT_CHARS, resolveReviewPrompts } from "../review/prompt.js";
import type { ReviewExecutionResult, ReviewExecutor } from "../review/types.js";
import { resolveAntigravityModel } from "./models.js";
import { antigravityEnvironment, getAntigravityExecutable } from "./runtime.js";

export interface AntigravityReviewExecutorOptions {
  model: string;
  reasoningVariant?: string | undefined;
  command?: { executable: string; prefixArgs?: readonly string[]; env?: NodeJS.ProcessEnv };
}

const AGENT = "diffowl-review";
// The CLI advertises its entire tool catalog even with a restricted agent.
// Also deny actions at the session level and inspect every streamed step.
const SESSION_SETTINGS = {
  agentMode: "plan",
  toolPermission: "strict",
  allowNonWorkspaceAccess: false,
  enableTerminalSandbox: true,
  useG1Credits: false,
  modelProvider: "",
  permissions: {
    deny: [
      "read_file(*)",
      "write_file(*)",
      "command(*)",
      "unsandboxed(*)",
      "read_url(*)",
      "execute_url(*)",
      "mcp(*)",
    ],
  },
};

const InitSchema = z.object({
  event: z.literal("init"),
  conversation_id: z.string().min(1),
  init: z.object({
    agent: z.literal(AGENT),
    cwd: z.string().min(1),
    model: z.string().min(1),
    tools: z.array(z.string()),
    permission_mode: z.literal("strict"),
  }),
});
const StepSchema = z.object({
  event: z.literal("step_update"),
  step_update: z.object({
    conversation_id: z.string().min(1),
    step_type: z.string(),
  }),
});
const ResultSchema = z.object({
  event: z.literal("result"),
  result: z.object({
    conversation_id: z.string(),
    status: z.string(),
    structured_output: z.json().optional(),
  }),
});
const EventSchema = z.discriminatedUnion("event", [InitSchema, StepSchema, ResultSchema]);

export function createAntigravityReviewExecutor(
  options: AntigravityReviewExecutorOptions,
): ReviewExecutor {
  if (!options.model.trim()) throw new TypeError("Antigravity model must not be empty.");
  return { execute: (input) => execute(options, input) };
}

async function execute(
  options: AntigravityReviewExecutorOptions,
  input: Parameters<ReviewExecutor["execute"]>[0],
): Promise<ReviewExecutionResult> {
  if (input.review.signal?.aborted) throw new ReviewCancelledError("Review cancelled by user.");
  if (process.platform === "win32") {
    throw new Error(
      "Antigravity review requires POSIX process groups, which are unavailable on Windows.",
    );
  }
  if (input.review.depth !== "shallow") {
    throw new Error(
      "Antigravity currently supports only `--depth shallow`. Default depth requires verified read-only exploration.",
    );
  }
  const timeoutMs = input.review.config.timeout * 1_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new RangeError("Antigravity review timeout must be positive.");
  const controller = new AbortController();
  const onAbort = () => controller.abort(new ReviewCancelledError("Review cancelled by user."));
  input.review.signal?.addEventListener("abort", onAbort, { once: true });
  if (input.review.signal?.aborted) onAbort();
  const timer = setTimeout(
    () =>
      controller.abort(
        new ReviewTimeoutError("Antigravity review timed out.", { phase: "antigravity-review" }),
      ),
    timeoutMs,
  );
  try {
    const preferencePaths = [await reviewersPath(input.review, controller.signal)];
    if (input.review.sharedStateDirectory) {
      preferencePaths.push(join(input.review.sharedStateDirectory, PREFERENCES_FILENAME));
    }
    const snapshotOptions = {
      disposable: input.review.disposableDirectory,
      ignoredPaths: "metadata" as const,
      preferencePaths,
    };
    const before = await captureRepositoryState(input.review.directory, {
      ...snapshotOptions,
      signal: controller.signal,
    }).catch((error: Error) => {
      controller.signal.throwIfAborted();
      throw error;
    });
    let outcome: { result: ReviewExecutionResult } | { error: Error };
    try {
      outcome = { result: await executeReview(options, input, controller.signal) };
    } catch (error) {
      outcome = { error: error instanceof Error ? error : new Error(String(error)) };
    }
    const cleanup = new AbortController();
    let cleanupTimer: NodeJS.Timeout | undefined;
    const startCleanupDeadline = () => {
      cleanupTimer ??= setTimeout(
        () => cleanup.abort(new Error("Antigravity repository check deadline exceeded.")),
        5_000,
      );
    };
    // A successful check uses the review deadline. After cancellation or failure,
    // finish the integrity check within a separate, bounded cleanup allowance.
    if ("error" in outcome || controller.signal.aborted) startCleanupDeadline();
    else controller.signal.addEventListener("abort", startCleanupDeadline, { once: true });
    try {
      const after = await captureRepositoryState(input.review.directory, {
        ...snapshotOptions,
        signal: cleanup.signal,
      }).catch((error: Error) => {
        const failure = "error" in outcome ? outcome.error : controller.signal.reason;
        if (failure instanceof Error) {
          throw new AggregateError(
            [failure, error],
            `${failure.message} Repository check failed: ${error.message}`,
          );
        }
        throw error;
      });
      const comparison = compareRepositoryStates(before, after);
      if (comparison.kind === "changed") {
        throw new Error(
          `Repository changed during Antigravity review: ${comparison.changedPaths.join(", ")}.`,
          {
            cause: controller.signal.aborted
              ? controller.signal.reason
              : "error" in outcome
                ? outcome.error
                : undefined,
          },
        );
      }
    } finally {
      clearTimeout(cleanupTimer);
      controller.signal.removeEventListener("abort", startCleanupDeadline);
    }
    if ("error" in outcome) throw outcome.error;
    controller.signal.throwIfAborted();
    return outcome.result;
  } finally {
    clearTimeout(timer);
    input.review.signal?.removeEventListener("abort", onAbort);
  }
}

async function executeReview(
  options: AntigravityReviewExecutorOptions,
  input: Parameters<ReviewExecutor["execute"]>[0],
  signal: AbortSignal,
): Promise<ReviewExecutionResult> {
  const started = performance.now();
  const prompts = resolveReviewPrompts({ ...input.review, documentMode: "native-json" });
  if (prompts.user.length > REVIEW_INPUT_LIMIT_CHARS)
    throw new ReviewInputTooLargeError(prompts.user.length, REVIEW_INPUT_LIMIT_CHARS);
  const env = antigravityEnvironment(options.command?.env);
  await checkGlobalCustomizations(env);
  signal.throwIfAborted();
  const temporaryRoot = await realpath(tmpdir());
  const repository = await realpath(input.review.directory);
  const relativeRoot = relative(repository, temporaryRoot);
  if (
    relativeRoot === "" ||
    (!isAbsolute(relativeRoot) && relativeRoot !== ".." && !relativeRoot.startsWith(`..${sep}`))
  ) {
    throw new Error("Antigravity needs a temporary directory outside the reviewed repository.");
  }
  await checkAncestorCustomizations(temporaryRoot);
  const directory = await mkdtemp(join(temporaryRoot, "diffowl-agy-"));
  try {
    const cwd = await realpath(directory);
    const login = await runCommand(options, ["login", "--status"], cwd, env, signal);
    await checkWorkspace(cwd);
    if (login.failed) {
      if (login.code === "ENOENT")
        throw new Error(
          "Antigravity executable was not found. Install `agy` and ensure it is on PATH.",
        );
      if (login.exitCode === 1 && /^Error: not signed in\b/m.test(login.stderr))
        throw new Error("Antigravity is signed out. Run `agy login` in your terminal.");
      throw new Error(
        "Could not check Antigravity login status. Use agy 1.5.28 or newer and run `agy login --status` in your terminal.",
      );
    }
    const catalog = await runCommand(
      options,
      ["--settings", JSON.stringify(SESSION_SETTINGS), "models"],
      cwd,
      env,
      signal,
    );
    await checkWorkspace(cwd);
    if (catalog.failed)
      throw new Error(
        "Antigravity model discovery failed. Check `agy login --status` and `agy models`.",
      );
    const model = resolveAntigravityModel(options.model, catalog.stdout, options.reasoningVariant);
    // Only this file supplies system instructions. The diff and any prior model
    // output stay in the user message, including on schema repair.
    const instructions = `---
name: ${AGENT}
description: Review the supplied changes for DiffOwl.
tools: [finish]
excludeDefaultComponents: true
inheritCustomizations: false
inheritMcp: false
subagent: false
---
${prompts.system}

Review only the supplied context. Use finish to submit the review. Do not call other tools.`;
    const agents = join(cwd, ".agents", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, `${AGENT}.md`), instructions, { flag: "wx" });
    input.onStatus?.("Reviewing changes with Antigravity...");
    let user = prompts.user;
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      input.onTelemetry?.({ type: "phase", phase: "turn-start", attempt });
      const terminal = await runAttempt(options, model, user, cwd, env, signal, input);
      await checkWorkspace(cwd, instructions);
      const decision = decideReviewAttempt({
        closed: validateReviewDocument(terminal.structured_output ?? null, "native-json"),
        attempt,
        mode: "native-json",
      });
      input.onTelemetry?.({ type: "phase", phase: "validation-repair", attempt });
      input.onTelemetry?.({
        type: "validation",
        outcome:
          decision.kind === "accept" ? "accepted" : decision.kind === "retry" ? "retry" : "failed",
      });
      if (decision.kind === "fail") throw decision.error;
      if (decision.kind === "retry") {
        user = `${prompts.user}\n\nPrevious review document:\n${JSON.stringify(terminal.structured_output ?? null)}\n\n${decision.userMessage}`;
        continue;
      }
      return {
        review: { report: decision.report, sessionId: terminal.conversation_id },
        timings: [
          {
            phase: "review-run",
            label: "Antigravity review run",
            ms: Math.round(performance.now() - started),
          },
        ],
      };
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function runAttempt(
  options: AntigravityReviewExecutorOptions,
  model: string,
  content: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  input: Parameters<ReviewExecutor["execute"]>[0],
): Promise<z.output<typeof ResultSchema>["result"]> {
  let init: z.output<typeof InitSchema> | undefined;
  let result: z.output<typeof ResultSchema>["result"] | undefined;
  const args = [
    "--settings",
    JSON.stringify({ ...SESSION_SETTINGS, trustedWorkspaces: [cwd] }),
    "--agent",
    AGENT,
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    "--model",
    model,
    ...(options.reasoningVariant === undefined ? [] : ["--effort", options.reasoningVariant]),
    "--print-timeout",
    `${Math.ceil(input.review.config.timeout)}s`,
    "--json-schema",
    JSON.stringify(REVIEW_DOCUMENT_OUTPUT_SCHEMA),
  ];
  const exit = await runCommand(
    options,
    args,
    cwd,
    env,
    signal,
    `${JSON.stringify({ event: "user", message: { content } })}\n`,
    async (line) => {
      let event: z.output<typeof EventSchema>;
      try {
        event = EventSchema.parse(JSON.parse(line));
      } catch {
        throw new Error("Antigravity emitted an unrecognized stream event.");
      }
      if (result) throw new Error("Antigravity emitted data after its final result.");
      switch (event.event) {
        case "init":
          if (init) throw new Error("Antigravity emitted duplicate initialization.");
          init = event;
          if (init.init.model !== model || (await realpath(init.init.cwd)) !== cwd) {
            throw new Error("Antigravity initialized with a different model or workspace.");
          }
          input.review.onProgress?.({
            type: "session",
            message: "Antigravity review started.",
            sessionId: init.conversation_id,
          });
          input.onTelemetry?.({ type: "phase", phase: "provider-work" });
          break;
        case "step_update":
          if (!init || event.step_update.conversation_id !== init.conversation_id) {
            throw new Error("Antigravity stream changed conversation identity.");
          }
          if (
            !["user_input", "agent_response", "checkpoint", "finish"].includes(
              event.step_update.step_type,
            )
          ) {
            throw new Error(
              `Antigravity attempted disallowed activity: ${event.step_update.step_type}.`,
            );
          }
          if (event.step_update.step_type === "agent_response") {
            input.onTelemetry?.({ type: "activity", activity: "provider" });
          }
          break;
        case "result":
          result = event.result;
          if (init && result.status === "SUCCESS") {
            if (result.conversation_id !== init.conversation_id)
              throw new Error("Antigravity conversation identity changed.");
            input.onTelemetry?.({ type: "activity", activity: "provider" });
          }
          break;
      }
    },
  );
  signal.throwIfAborted();
  if (exit.failed || !init || !result || result.status !== "SUCCESS") {
    throw new Error(
      "Antigravity did not complete the review successfully. Check `agy login --status` and `agy models`.",
    );
  }
  return result;
}

async function checkWorkspace(cwd: string, instructions?: string): Promise<void> {
  const changed = new Error("Antigravity temporary workspace changed during review.");
  if (!(await lstat(cwd)).isDirectory()) throw changed;
  if (instructions === undefined) {
    if ((await readdir(cwd)).length) throw changed;
    return;
  }
  // Check each level before descending so a replacement symlink is never followed.
  let path = cwd;
  const file = `${AGENT}.md`;
  for (const name of [".agents", "agents", file]) {
    const entries = await readdir(path, { withFileTypes: true });
    const entry = entries[0];
    if (entries.length !== 1 || entry?.name !== name) throw changed;
    if (name === file ? !entry.isFile() : !entry.isDirectory()) throw changed;
    path = join(path, name);
  }
  // The end offset is inclusive. One extra byte detects appended content.
  const expected = Buffer.from(instructions);
  const actual = await buffer(createReadStream(path, { end: expected.length }));
  if (!expected.equals(actual)) throw changed;
}

async function checkGlobalCustomizations(env: NodeJS.ProcessEnv): Promise<void> {
  const home = env["HOME"] || homedir();
  const paths = [
    ".gemini/config/hooks.json",
    ".gemini/config/mcp_config.json",
    ".gemini/config/plugins",
    ".gemini/config/plugins.json",
    ".gemini/config/agents.json",
    ".gemini/config/agents",
    ".gemini/config/rules.json",
    ".gemini/config/rules",
    ".gemini/config/skills.json",
    ".gemini/config/skills",
    ".gemini/config/AGENTS.md",
    ".gemini/config/GEMINI.md",
    ".gemini/AGENTS.md",
    ".gemini/GEMINI.md",
    ".gemini/skills",
    ".agents/skills",
    ".gemini/antigravity-cli/skills",
  ];
  for (const path of paths) {
    const target = join(home, path);
    const entry = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!entry) continue;
    // A clean agy profile can contain a zero-byte MCP placeholder.
    if (path === ".gemini/config/mcp_config.json" && entry.isFile() && entry.size === 0) continue;
    if (entry.isDirectory() && (await readdir(target)).length === 0) continue;
    // Do not read configuration files, which can contain credentials. A fresh profile
    // avoids loading user hooks, MCP servers, plugins, and unrelated instructions.
    throw new Error(
      `Antigravity cannot safely load global customization ${path}. Use an isolated Antigravity profile without hooks, MCP, plugins, or custom instructions.`,
    );
  }
}

async function checkAncestorCustomizations(directory: string): Promise<void> {
  // Discovery also walks parent directories of the temporary workspace.
  for (let current = directory; ; current = dirname(current)) {
    for (const name of [
      ".git",
      "AGENTS.md",
      "GEMINI.md",
      ".agents",
      ".agent",
      "_agents",
      "_agent",
      ".gemini/config.json",
    ]) {
      const entry = await lstat(join(current, name)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      // A commit review may be running in a different, disposable worktree.
      if (entry && name === ".git")
        throw new Error("Antigravity needs a temporary directory outside any Git worktree.");
      if (entry)
        throw new Error(
          "Antigravity temporary workspace has inherited customizations. Set a clean temporary directory outside the repository.",
        );
    }
    if (dirname(current) === current) return;
  }
}

async function runCommand(
  options: AntigravityReviewExecutorOptions,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  input?: string,
  onLine?: (line: string) => Promise<void>,
) {
  signal.throwIfAborted();
  const childOptions = {
    cwd,
    env,
    extendEnv: false,
    cancelSignal: signal,
    reject: false,
    detached: true,
    maxBuffer: 8_000_000,
    forceKillAfterDelay: 1_000,
  };
  if (input !== undefined) Object.assign(childOptions, { input });
  const child = execa(
    options.command?.executable ?? getAntigravityExecutable(),
    [...(options.command?.prefixArgs ?? []), ...args],
    childOptions,
  );
  const completion = child.then((exit) => exit);
  void completion.catch(() => undefined);
  let stopping: Promise<void> | undefined;
  const stopGroup = () => {
    if (child.pid === undefined) return Promise.resolve();
    stopping ??= stopProcessGroup(child.pid);
    return stopping;
  };
  let rejectAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = () => reject(signal.reason);
  });
  const stop = () => {
    void stopGroup().catch(() => undefined);
    rejectAbort();
  };
  void aborted.catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    if (onLine) {
      for await (const line of createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
        signal,
      })) {
        if (line.trim()) await onLine(line);
      }
    }
    const exit = await Promise.race([completion, aborted]);
    if (child.pid !== undefined && processGroupAlive(child.pid)) {
      throw new Error("Antigravity left running descendants in its process group after exit.");
    }
    signal.throwIfAborted();
    return exit;
  } catch (error) {
    const cleanupError = await stopGroup().catch((failure: Error) => failure);
    await waitForCleanup(completion);
    const failure = signal.aborted ? signal.reason : error;
    if (cleanupError) {
      throw new AggregateError(
        [failure, cleanupError],
        `${failure instanceof Error ? failure.message : String(failure)} Process group cleanup failed: ${cleanupError.message}`,
      );
    }
    throw failure;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function waitForCleanup(completion: PromiseLike<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      completion,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 5_000);
      }),
    ]).catch(() => undefined);
  } finally {
    clearTimeout(timer);
  }
}

function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

async function stopProcessGroup(pid: number): Promise<void> {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}
