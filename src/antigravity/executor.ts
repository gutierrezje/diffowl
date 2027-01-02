import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { z } from "zod";
import {
  captureRepositoryState,
  compareRepositoryStates,
  startRepositoryCheckDeadline,
} from "../codex/repository-guard.js";
import { getReviewPreferenceSources } from "../review-preference.js";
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
import { EXPLORATION_INSTRUCTIONS, EXPLORATION_SCHEMA, prepareExploration } from "./exploration.js";
import { resolveAntigravityModel } from "./models.js";
import {
  AntigravityCleanupError,
  type AntigravityCommand,
  antigravityEnvironment,
  createAntigravityWorkspace,
  ISOLATES_PROFILE,
  MISSING_EXECUTABLE,
  removeAntigravityWorkspace,
  runCommand,
} from "./runtime.js";

export interface AntigravityReviewExecutorOptions {
  model: string;
  reasoningVariant?: string | undefined;
  command?: AntigravityCommand;
}

const AGENT = "diffowl-review";
const GIT_HEAD = "ref: refs/heads/main\n";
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
    denied_actions: z.array(z.unknown()).max(0).optional(),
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
  const timeoutMs = input.review.config.timeout * 1_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new RangeError("Antigravity review timeout must be positive.");
  const controller = new AbortController();
  const onAbort = () => controller.abort(new ReviewCancelledError("Review cancelled by user."));
  input.review.signal?.addEventListener("abort", onAbort, { once: true });
  if (input.review.signal?.aborted) onAbort();
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(
    () =>
      controller.abort(
        new ReviewTimeoutError("Antigravity review timed out.", { phase: "antigravity-review" }),
      ),
    timeoutMs,
  );
  try {
    const snapshotOptions = {
      disposable: input.review.disposableDirectory,
      ignoredPaths: "metadata" as const,
      preferencePaths: await getReviewPreferenceSources(input.review, controller.signal),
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
      outcome = { result: await executeReview(options, input, controller.signal, deadline) };
    } catch (error) {
      // Git and the CLI can reject with process errors when the shared deadline fires.
      // A failed cleanup already names the reason, and hiding it could leave a process unnoticed.
      const failure =
        controller.signal.aborted && !(error instanceof AntigravityCleanupError)
          ? controller.signal.reason
          : error;
      outcome = { error: failure instanceof Error ? failure : new Error(String(failure)) };
    }
    const primaryError = () => ("error" in outcome ? outcome.error : controller.signal.reason);
    const checkDeadline = startRepositoryCheckDeadline({
      review: controller.signal,
      failed: "error" in outcome,
      cleanupMs: 5_000,
      error: new Error("Antigravity repository check deadline exceeded."),
    });
    try {
      const after = await captureRepositoryState(input.review.directory, {
        ...snapshotOptions,
        signal: checkDeadline.signal,
      }).catch((error: Error) => {
        const failure = primaryError();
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
        const cause = primaryError();
        const changed = `Repository changed during Antigravity review: ${comparison.changedPaths.join(", ")}.`;
        throw new Error(
          cause instanceof AntigravityCleanupError
            ? `${changed} Cleanup failed: ${cause.cleanupMessage}`
            : changed,
          { cause },
        );
      }
    } finally {
      checkDeadline.clear();
    }
    if ("error" in outcome) throw primaryError();
    // The review finished in time, so a deadline that passed during the check does not discard it.
    if (input.review.signal?.aborted) throw new ReviewCancelledError("Review cancelled by user.");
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
  deadline: number,
): Promise<ReviewExecutionResult> {
  const started = performance.now();
  const prompts = resolveReviewPrompts({ ...input.review, documentMode: "native-json" });
  if (prompts.user.length > REVIEW_INPUT_LIMIT_CHARS)
    throw new ReviewInputTooLargeError(prompts.user.length, REVIEW_INPUT_LIMIT_CHARS);
  let env = antigravityEnvironment(options.command?.env);
  const userHome = env["HOME"] || homedir();
  if (!ISOLATES_PROFILE) await checkGlobalCustomizations(userHome);
  signal.throwIfAborted();
  const explore = await prepareExploration(input, signal);
  // A commit or branch review reads a separate checkout of the snapshot's repository.
  const directory = await createAntigravityWorkspace(
    input.review.directory,
    ...(input.snapshot ? [input.snapshot.root] : []),
  );
  let result: Awaited<ReturnType<ReviewExecutor["execute"]>>;
  try {
    let cwd = await realpath(directory);
    if (ISOLATES_PROFILE) {
      const home = join(cwd, "home");
      env = antigravityEnvironment({ ...options.command?.env, HOME: home, USERPROFILE: home });
      cwd = await isolateWorkspace(cwd, home);
      if (process.platform === "darwin") await linkKeychains(userHome, home);
    }
    const login = await runCommand(options.command, ["login", "--status"], cwd, env, signal);
    await checkWorkspace(cwd);
    if (login.failed) {
      if (login.code === "ENOENT") throw new Error(MISSING_EXECUTABLE);
      if (login.exitCode === 1 && /^Error: not signed in\b/m.test(login.stderr))
        throw new Error("Antigravity is signed out. Run `agy login` in your terminal.");
      throw new Error(
        "Could not check Antigravity login status. Use agy 1.5.28 or newer and run `agy login --status` in your terminal.",
      );
    }
    const catalog = await runCommand(
      options.command,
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

${explore ? EXPLORATION_INSTRUCTIONS : "Review only the supplied context. Use finish to submit the review. Do not call other tools."}`;
    const agents = join(cwd, ".agents", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, `${AGENT}.md`), instructions, { flag: "wx" });
    input.onStatus?.("Reviewing changes with Antigravity...");
    let context = prompts.user;
    let user = context;
    let attempt = 1;
    let turn = 0;
    for (;;) {
      signal.throwIfAborted();
      turn++;
      input.onTelemetry?.({ type: "phase", phase: "turn-start", attempt: turn });
      let terminal: Awaited<ReturnType<typeof runAttempt>>;
      try {
        terminal = await runAttempt(options, model, user, cwd, env, signal, input, deadline, turn);
      } finally {
        input.onTelemetry?.({ type: "provider-finished" });
      }
      input.onTelemetry?.({ type: "phase", phase: "protocol-check" });
      await checkWorkspace(cwd, instructions);
      const document = terminal.structured_output ?? null;
      const closed = explore
        ? await explore(document, context)
        : validateReviewDocument(document, "native-json");
      if (closed.kind === "continue") {
        context = closed.context;
        user = context;
        continue;
      }
      input.onTelemetry?.({ type: "phase", phase: "validation-repair", attempt });
      const decision = decideReviewAttempt({ closed, attempt, mode: "native-json" });
      input.onTelemetry?.({
        type: "validation",
        outcome:
          decision.kind === "accept" ? "accepted" : decision.kind === "retry" ? "retry" : "failed",
      });
      if (decision.kind === "fail") throw decision.error;
      if (decision.kind === "retry") {
        attempt = decision.nextAttempt;
        user = `${context}\n\nPrevious review document:\n${JSON.stringify(terminal.structured_output ?? null)}\n\n${decision.userMessage}`;
        continue;
      }
      result = {
        review: { report: decision.report, sessionId: terminal.conversation_id },
        timings: [
          {
            phase: "review-run",
            label: "Antigravity review run",
            ms: Math.round(performance.now() - started),
          },
        ],
      };
      break;
    }
  } catch (error) {
    const cause =
      signal.aborted && !(error instanceof AntigravityCleanupError) ? signal.reason : error;
    const failure = cause instanceof Error ? cause : new Error(String(cause));
    await removeAntigravityWorkspace(directory).catch((removalError: Error) => {
      throw new AntigravityCleanupError(failure, removalError);
    });
    throw failure;
  }
  await removeAntigravityWorkspace(directory).catch((error: Error) => {
    throw new AntigravityCleanupError(error, error);
  });
  return result;
}

async function runAttempt(
  options: AntigravityReviewExecutorOptions,
  model: string,
  content: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  input: Parameters<ReviewExecutor["execute"]>[0],
  deadline: number,
  turn: number,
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
    `${Math.max(1, Math.floor((deadline - performance.now()) / 1_000))}s`,
    "--json-schema",
    JSON.stringify(
      input.review.depth === "default" ? EXPLORATION_SCHEMA : REVIEW_DOCUMENT_OUTPUT_SCHEMA,
    ),
  ];
  const exit = await runCommand(
    options.command,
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
          if (turn === 1)
            input.review.onProgress?.({
              type: "session",
              message: "Antigravity review started.",
              sessionId: init.conversation_id,
            });
          input.onTelemetry?.({ type: "phase", phase: "provider-work", attempt: turn });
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
  if (ISOLATES_PROFILE) {
    // The CLI also loads from the directories that isolateWorkspace prepared around this one.
    const root = dirname(cwd);
    const git = join(root, ".git");
    const intact =
      (await hasOnly(root, [".git", "home", "work"], [])) &&
      (await hasOnly(git, ["objects", "refs"], ["HEAD"])) &&
      (await hasContents(join(git, "HEAD"), GIT_HEAD));
    if (!intact) throw changed;
    await checkGlobalCustomizations(join(root, "home")).catch(() => {
      throw changed;
    });
  }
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
  if (!(await hasContents(path, instructions))) throw changed;
}

async function hasContents(path: string, contents: string): Promise<boolean> {
  // The end offset is inclusive. One extra byte detects appended content.
  const expected = Buffer.from(contents);
  return expected.equals(await buffer(createReadStream(path, { end: expected.length })));
}

/**
 * Gives the CLI an empty profile, and a directory where it finds none of the user's
 * customizations.
 */
async function isolateWorkspace(root: string, home: string): Promise<string> {
  // The CLI searches parent directories up to the root of the Git repository around it. It
  // ignores an empty .git directory, so this is the least that Git accepts.
  for (const name of ["objects", "refs"])
    await mkdir(join(root, ".git", name), { recursive: true });
  await writeFile(join(root, ".git", "HEAD"), GIT_HEAD);
  await mkdir(home);
  const workspace = join(root, "work");
  await mkdir(workspace);
  return workspace;
}

/**
 * Keeps the CLI signed in with an empty profile. macOS looks for the login keychain, where the CLI
 * stores its sign-in, under HOME. Windows finds the sign-in without the profile.
 */
async function linkKeychains(userHome: string, home: string): Promise<void> {
  await mkdir(join(home, "Library"));
  await symlink(join(userHome, "Library", "Keychains"), join(home, "Library", "Keychains"));
}

async function hasOnly(path: string, directories: string[], files: string[]): Promise<boolean> {
  const entries = await readdir(path, { withFileTypes: true });
  return (
    entries.length === directories.length + files.length &&
    entries.every((entry) =>
      entry.isDirectory()
        ? directories.includes(entry.name)
        : entry.isFile() && files.includes(entry.name),
    )
  );
}

async function checkGlobalCustomizations(home: string): Promise<void> {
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
