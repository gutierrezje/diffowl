import { lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { execa } from "execa";
import { z } from "zod";
import { captureRepositoryState, compareRepositoryStates } from "../codex/repository-guard.js";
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

// Headless mode has no tool allowlist. Deny every documented permission category for
// the session, then reject any tool step even if the CLI reports a successful result.
const SESSION_SETTINGS = JSON.stringify({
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
});

const InitSchema = z.object({
  event: z.literal("init"),
  conversation_id: z.string().min(1),
  init: z.object({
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
    const before = await captureRepositoryState(input.review.directory, {
      disposable: input.review.disposableDirectory,
      signal: controller.signal,
    });
    let outcome: { result: ReviewExecutionResult } | { error: Error };
    try {
      outcome = { result: await executeReview(options, input, controller.signal) };
    } catch (error) {
      const failure: unknown = controller.signal.aborted ? controller.signal.reason : error;
      outcome = { error: failure instanceof Error ? failure : new Error(String(failure)) };
    }
    const cleanup = new AbortController();
    const cleanupTimer = setTimeout(
      () => cleanup.abort(new Error("Antigravity repository check deadline exceeded.")),
      5_000,
    );
    try {
      const after = await captureRepositoryState(input.review.directory, {
        disposable: input.review.disposableDirectory,
        signal: cleanup.signal,
      }).catch((error: Error) => {
        if ("error" in outcome) {
          throw new AggregateError(
            [outcome.error, error],
            `${outcome.error.message} Repository check failed: ${error.message}`,
          );
        }
        throw error;
      });
      const comparison = compareRepositoryStates(before, after);
      if (comparison.kind === "changed") {
        throw new Error(
          `Repository changed during Antigravity review: ${comparison.changedPaths.join(", ")}.`,
          {
            cause: "error" in outcome ? outcome.error : undefined,
          },
        );
      }
    } finally {
      clearTimeout(cleanupTimer);
    }
    if ("error" in outcome) throw outcome.error;
    controller.signal.throwIfAborted();
    return outcome.result;
  } catch (error) {
    if (controller.signal.aborted && !(error instanceof AggregateError))
      throw controller.signal.reason;
    throw error;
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
    if (login.failed) {
      if (login.code === "ENOENT")
        throw new Error(
          "Antigravity executable was not found. Install `agy` and ensure it is on PATH.",
        );
      throw new Error("Antigravity is signed out. Run `agy login` in your terminal.");
    }
    const catalog = await runCommand(
      options,
      ["--settings", SESSION_SETTINGS, "models"],
      cwd,
      env,
      signal,
    );
    if (catalog.failed)
      throw new Error(
        "Antigravity model discovery failed. Check `agy login --status` and `agy models`.",
      );
    const model = resolveAntigravityModel(options.model, catalog.stdout, options.reasoningVariant);
    const prompts = resolveReviewPrompts({ ...input.review, documentMode: "native-json" });
    input.onStatus?.("Reviewing changes with Antigravity...");
    let user = prompts.user;
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      const content = `${prompts.system}\n\nReview only the supplied context. Do not invoke tools, read files, run commands, or delegate.\n\n${user}`;
      if (content.length > REVIEW_INPUT_LIMIT_CHARS)
        throw new ReviewInputTooLargeError(content.length, REVIEW_INPUT_LIMIT_CHARS);
      input.onTelemetry?.({ type: "phase", phase: "turn-start", attempt });
      const terminal = await runAttempt(options, model, content, cwd, env, signal, input);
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
    SESSION_SETTINGS,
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
          break;
        case "result":
          result = event.result;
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
  if (result.conversation_id !== init.conversation_id)
    throw new Error("Antigravity conversation identity changed.");
  return result;
}

async function checkGlobalCustomizations(env: NodeJS.ProcessEnv): Promise<void> {
  const home = (process.platform === "win32" ? env["USERPROFILE"] : env["HOME"]) || homedir();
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
    detached: process.platform !== "win32",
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
    if (child.pid !== undefined && process.platform !== "win32" && processGroupAlive(child.pid)) {
      await stopGroup();
      throw new Error("Antigravity left running descendants after exit.");
    }
    signal.throwIfAborted();
    return exit;
  } catch (error) {
    await stopGroup();
    await waitForCleanup(completion);
    signal.throwIfAborted();
    throw error;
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
  if (process.platform === "win32") {
    await execa("taskkill", ["/pid", String(pid), "/t", "/f"], {
      reject: false,
      timeout: 5_000,
      stdout: "ignore",
      stderr: "ignore",
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}
