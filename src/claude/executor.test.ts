import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterEach, describe, expect, it, vi } from "vitest";
import { duringFinalCheck } from "../codex/repository-guard.test-support.js";
import { DiffOwlConfigSchema } from "../config.js";
import { ReviewCancelledError, ReviewTimeoutError } from "../review/errors.js";
import type { ReviewOptions } from "../review/types.js";
import {
  CLEANUP_LIMIT_MS,
  holdTimeLimits,
  isRunning,
  REVIEW_LIMIT_MS,
  waitDuring,
} from "../test/time-limits.js";
import { createClaudeReviewExecutor } from "./executor.js";

const fixture = fileURLToPath(new URL("./fixtures/mock-claude.mjs", import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("Claude review executor", () => {
  it("names a missing runtime without losing the executable error", async () => {
    const directory = await repository();
    const executor = createClaudeReviewExecutor({
      model: "sonnet",
      command: { executable: join(directory, "missing-claude") },
    });
    await expect(
      executor.execute({
        review: {
          target: { kind: "staged" },
          directory,
          config: DiffOwlConfigSchema.parse({}),
          depth: "default",
        },
      }),
    ).rejects.toThrow("not found");
  });

  it("passes a supported reasoning effort to the Claude runtime", async () => {
    const directory = await repository();
    const evidence = join(dirname(directory), `${basename(directory)}-effort.json`);
    try {
      await execute(directory, "success", { MOCK_CLAUDE_EVIDENCE: evidence }, undefined, "high");
      const request = JSON.parse(await readFile(evidence, "utf8"));
      const index = request.args.indexOf("--effort");
      expect(index).toBeGreaterThan(-1);
      expect(request.args[index + 1]).toBe("high");
    } finally {
      await rm(evidence, { force: true });
    }
  });

  it("preserves Windows system paths in the Claude child environment", async () => {
    const directory = await repository();
    const evidence = join(dirname(directory), `${basename(directory)}-windows-env.json`);
    try {
      await execute(directory, "success", {
        MOCK_CLAUDE_EVIDENCE: evidence,
        SystemRoot: "C:\\Windows",
        WINDIR: "C:\\Windows",
      });
      const request = JSON.parse(await readFile(evidence, "utf8"));
      expect(request.windowsEnvironment).toEqual({
        SystemRoot: "C:\\Windows",
        WINDIR: "C:\\Windows",
      });
    } finally {
      await rm(evidence, { force: true });
    }
  });

  it("inherits only the cloud-session authentication variables into the Claude child environment", async () => {
    const directory = await repository();
    const evidence = join(dirname(directory), `${basename(directory)}-cloud-env.json`);
    vi.stubEnv("CLAUDE_SESSION_INGRESS_TOKEN_FILE", "/run/session/ingress-token");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    vi.stubEnv("CLAUDE_CODE_REMOTE_SESSION_ID", "session_fixture");
    try {
      await execute(directory, "success", { MOCK_CLAUDE_EVIDENCE: evidence });
      const request = JSON.parse(await readFile(evidence, "utf8"));
      expect(request.cloudEnvironment).toEqual({
        CLAUDE_SESSION_INGRESS_TOKEN_FILE: "/run/session/ingress-token",
        CLAUDE_CODE_REMOTE: "true",
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(evidence, { force: true });
    }
  });

  it.each([
    ["windows-missing-runtime", "Claude Code executable was not found"],
    ["invalid", "after 3 attempts"],
    ["authentication", "Login expired"],
    ["missing-result", "without a review"],
    ["nonzero", "without a review"],
    ["after-result", "after its final result"],
    ["unsafe-startup", "read-only policy"],
    ["mutation", "Repository changed"],
  ])("fails closed for %s", async (mode, message) => {
    const directory = await repository();
    await expect(execute(directory, mode)).rejects.toThrow(message);
  });

  it.each(["invalid", "protocol", "timeout", "cancel"])(
    "reports repository mutations when the review ends through %s",
    async (mode) => {
      const directory = await repository();
      const limits = holdTimeLimits();
      const controller = new AbortController();
      const promise = execute(directory, `mutation-${mode}`, {}, controller.signal);
      try {
        if (mode === "cancel" || mode === "timeout") {
          await waitDuring(promise, async () => {
            const content = await readFile(join(directory, "sample.ts"), "utf8");
            return content === "mutation\n" || undefined;
          });
          if (mode === "cancel") controller.abort();
          else await limits.expire(REVIEW_LIMIT_MS);
        }
        await expect(promise).rejects.toThrow(
          "Repository changed during Claude review: sample.ts.",
        );
      } finally {
        controller.abort();
        await promise.catch(() => undefined);
      }
    },
  );

  it("retains the execution error when the final repository check also fails", async () => {
    const directory = await repository();
    const promise = execute(directory, "cleanup-failure");
    await expect(promise).rejects.toThrow("invalid protocol");
    await expect(promise).rejects.toThrow("Repository check failed");
  });

  it("keeps a finished review when the final repository check outlasts the cleanup allowance", async () => {
    const directory = await repository();
    const limits = holdTimeLimits();
    // The cleanup allowance must not run yet. If it does, this ends it and stops the check.
    duringFinalCheck(() => void limits.expire(CLEANUP_LIMIT_MS));
    await expect(execute(directory, "success")).resolves.toMatchObject({
      review: { sessionId: "claude-fixture-session" },
    });
  });

  it("keeps a finished review when the final repository check is running at the review deadline", async () => {
    const directory = await repository();
    const limits = holdTimeLimits();
    duringFinalCheck(() => limits.expire(REVIEW_LIMIT_MS));
    await expect(execute(directory, "success")).resolves.toMatchObject({
      review: { sessionId: "claude-fixture-session" },
    });
  });

  it("reports cancellation during the final repository check", async () => {
    const directory = await repository();
    const controller = new AbortController();
    duringFinalCheck(() => controller.abort());
    await expect(execute(directory, "success", {}, controller.signal)).rejects.toBeInstanceOf(
      ReviewCancelledError,
    );
  });

  it("reports cancellation during the final repository check after the review deadline", async () => {
    const directory = await repository();
    const controller = new AbortController();
    const limits = holdTimeLimits();
    duringFinalCheck(async () => {
      await limits.expire(REVIEW_LIMIT_MS);
      controller.abort();
    });
    await expect(execute(directory, "success", {}, controller.signal)).rejects.toBeInstanceOf(
      ReviewCancelledError,
    );
  });

  it("stops a hung CLI at the review deadline", async () => {
    const directory = await repository();
    const evidence = join(dirname(directory), `${basename(directory)}-hang.json`);
    const limits = holdTimeLimits();
    const promise = execute(directory, "hang", { MOCK_CLAUDE_EVIDENCE: evidence });
    try {
      const { pid } = await waitDuring(promise, () => readEvidence(evidence));
      await limits.expire(REVIEW_LIMIT_MS);
      await expect(promise).rejects.toBeInstanceOf(ReviewTimeoutError);
      expect(isRunning(pid)).toBe(false);
    } finally {
      await rm(evidence, { force: true });
    }
  });

  it("honors cancellation before touching the repository or starting Claude", async () => {
    const signal = AbortSignal.abort();
    await expect(
      execute("/missing-review-repository", "success", {}, signal),
    ).rejects.toBeInstanceOf(ReviewCancelledError);
  });

  it("rejects tool calls outside the read-only set even when startup advertised a safe policy", async () => {
    const directory = await repository();
    await expect(execute(directory, "unsafe-tool")).rejects.toThrow("disallowed tool Edit");
  });

  it("cancels an active CLI review and waits for its process to stop", async () => {
    const directory = await repository();
    const evidence = join(dirname(directory), `${basename(directory)}-cancel.json`);
    const controller = new AbortController();
    const promise = execute(
      directory,
      "hang",
      { MOCK_CLAUDE_EVIDENCE: evidence },
      controller.signal,
    );
    try {
      const { pid } = await waitDuring(promise, () => readEvidence(evidence));
      controller.abort();
      await expect(promise).rejects.toBeInstanceOf(ReviewCancelledError);
      expect(isRunning(pid)).toBe(false);
    } finally {
      controller.abort();
      await promise.catch(() => undefined);
      await rm(evidence, { force: true });
    }
  });

  it("rejects and stops a descendant left behind by a successful CLI process", async () => {
    if (process.platform === "win32") return;
    const directory = await repository();
    const evidence = join(dirname(directory), `${basename(directory)}-descendant.txt`);
    try {
      await expect(
        execute(directory, "descendant", { MOCK_CLAUDE_EVIDENCE: evidence }),
      ).rejects.toThrow("descendants");
      const { descendant } = await readEvidence(evidence);
      expect(isRunning(descendant)).toBe(false);
    } finally {
      await rm(evidence, { force: true });
    }
  });

  it("rejects a successful CLI process whose descendant only holds stderr open", async () => {
    if (process.platform === "win32") return;
    const directory = await repository();
    const evidence = join(dirname(directory), `${basename(directory)}-stderr.txt`);
    const limits = holdTimeLimits();
    const promise = execute(directory, "descendant-stderr", { MOCK_CLAUDE_EVIDENCE: evidence });
    try {
      const { pid, descendant } = await waitDuring(promise, () => readDescendant(evidence));
      // Cleanup must not count as the reason the CLI stopped, so let it exit by itself first.
      await waitDuring(promise, () => !isRunning(pid) || undefined);
      await limits.expire(CLEANUP_LIMIT_MS);
      await expect(promise).rejects.toThrow("descendants");
      expect(isRunning(descendant)).toBe(false);
    } finally {
      await rm(evidence, { force: true });
    }
  });

  it("accepts a clean exit that a stalled event loop delivers after the close deadline", async () => {
    if (process.platform === "win32") return;
    const directory = await repository();
    const evidence = join(dirname(directory), `${basename(directory)}-stall.json`);
    const limits = holdTimeLimits();
    const promise = execute(directory, "slow-exit", { MOCK_CLAUDE_EVIDENCE: evidence });
    try {
      // Block the event loop until the CLI has exited, so its exit is still undelivered when the
      // deadline passes.
      await limits.expire(CLEANUP_LIMIT_MS, () => {
        const { pid } = JSON.parse(readFileSync(evidence, "utf8"));
        process.kill(pid, "SIGUSR2");
        // Vitest cannot stop a loop that blocks its own timers.
        const giveUp = performance.now() + 30_000;
        while (!hasExited(pid)) {
          if (performance.now() > giveUp) throw new Error("The CLI did not exit.");
        }
      });
      const result = await promise;
      expect(result.review.sessionId).toBe("claude-fixture-session");
    } finally {
      await rm(evidence, { force: true });
    }
  });

  // macOS answers EPERM for a process group whose remaining members are already exiting.
  it.each(["probe", "kill"] as const)(
    "reports descendants when the group %s briefly returns EPERM",
    async (step) => {
      if (process.platform === "win32") return;
      const directory = await repository();
      const evidence = join(dirname(directory), `${basename(directory)}-eperm.txt`);
      const kill = process.kill.bind(process);
      let killed = false;
      let denied = false;
      const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid >= 0) return kill(pid, signal);
        const deny = !denied && (step === "kill" ? signal === "SIGKILL" : killed);
        if (signal === "SIGKILL") {
          kill(pid, signal);
          killed = true;
        }
        if (!deny) return signal === "SIGKILL" ? true : kill(pid, signal);
        denied = true;
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      });
      try {
        await expect(
          execute(directory, "descendant", { MOCK_CLAUDE_EVIDENCE: evidence }),
        ).rejects.toThrow("descendants");
        expect(denied).toBe(true);
        const { descendant } = await readEvidence(evidence);
        expect(() => kill(descendant, 0)).toThrow();
      } finally {
        spy.mockRestore();
        await rm(evidence, { force: true });
      }
    },
  );

  it("reports EPERM when a live descendant cannot be signalled", async () => {
    if (process.platform === "win32") return;
    const directory = await repository();
    const evidence = join(dirname(directory), `${basename(directory)}-denied.txt`);
    const kill = process.kill.bind(process);
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid >= 0) return kill(pid, signal);
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    try {
      await expect(
        execute(directory, "descendant", { MOCK_CLAUDE_EVIDENCE: evidence }),
      ).rejects.toMatchObject({ code: "EPERM" });
    } finally {
      spy.mockRestore();
      kill((await readEvidence(evidence)).descendant, "SIGKILL");
      await rm(evidence, { force: true });
    }
  });

  it.each(["timeout", "cancel"] as const)(
    "bounds %s when a descendant keeps the output pipe open",
    async (termination) => {
      if (process.platform === "win32") return;
      const directory = await repository();
      const evidence = join(dirname(directory), `${basename(directory)}-pipe.txt`);
      const controller = new AbortController();
      const limits = holdTimeLimits();
      const promise = execute(
        directory,
        termination === "timeout" ? "descendant-pipe" : "descendant-pipe-hang",
        { MOCK_CLAUDE_EVIDENCE: evidence },
        controller.signal,
      );
      let descendant = 0;
      try {
        ({ descendant } = await waitDuring(promise, () => readDescendant(evidence)));
        if (termination === "cancel") controller.abort();
        else await limits.expire(REVIEW_LIMIT_MS);
        await limits.expire(CLEANUP_LIMIT_MS);
        await expect(promise).rejects.toBeInstanceOf(
          termination === "cancel" ? ReviewCancelledError : ReviewTimeoutError,
        );
        expect(isRunning(descendant)).toBe(false);
      } finally {
        controller.abort();
        if (descendant && isRunning(descendant)) process.kill(descendant, "SIGKILL");
        await rm(evidence, { force: true });
      }
    },
  );

  it("repairs invalid native output with the original context and aggregates attempt usage", async () => {
    const directory = await repository();
    const result = await execute(directory, "retry");
    expect(result.review.report.summary).toBe("Repaired review");
    expect(result.review.usage?.tokens.input).toBe(46);
  });

  it.each(["fallback-model", "remapped-model"])("records the observed %s", async (mode) => {
    const directory = await repository();
    const result = await execute(directory, mode);
    expect(result.effectiveModel).toBe("claude-opus-fixture");
  });

  it("does not reuse an earlier model when the final assistant message omits its identity", async () => {
    const directory = await repository();
    const result = await execute(directory, "last-assistant-model-unknown");
    expect(result.effectiveModel).toBeUndefined();
  });

  it.each(["usage-cache-omitted", "usage-cache-null"])(
    "accepts a review when %s leaves cache usage unknown",
    async (mode) => {
      const directory = await repository();
      const result = await execute(directory, mode);
      expect(result.review.report.summary).toBe("Synthetic review");
      expect(result.review.usage).toBeUndefined();
    },
  );

  it("preserves zero cache usage as known data", async () => {
    const directory = await repository();
    const result = await execute(directory, "usage-cache-zero");
    expect(result.review.usage?.tokens.input).toBe(10);
    expect(result.review.usage?.tokens.cache).toEqual({ read: 0, write: 0 });
  });

  it("omits aggregate usage when a retry attempt has unknown cache counts", async () => {
    const directory = await repository();
    const result = await execute(directory, "retry-cache-unknown");
    expect(result.review.report.summary).toBe("Repaired review");
    expect(result.review.usage).toBeUndefined();
  });

  it.each([
    ["usage-cache-string", "cache_read_input_tokens"],
    ["usage-cache-negative", "cache_creation_input_tokens"],
  ])("rejects invalid cache usage metadata from %s", async (mode, field) => {
    const directory = await repository();
    await expect(execute(directory, mode)).rejects.toThrow(field);
  });

  it("leaves model provenance unknown when multiple models ran without a final model identity", async () => {
    const directory = await repository();
    const result = await execute(directory, "ambiguous-model");
    expect(result.effectiveModel).toBeUndefined();
  });

  it("accepts a native review after a clean CLI exit and reports observed model and usage", async () => {
    const directory = await repository();
    const evidence = join(dirname(directory), `${basename(directory)}-request.json`);
    try {
      const result = await execute(directory, "success", { MOCK_CLAUDE_EVIDENCE: evidence });
      expect(result).toMatchObject({
        review: {
          report: { summary: "Synthetic review", findings: [] },
          sessionId: "claude-fixture-session",
          usage: {
            tokens: { input: 23, output: 5, reasoning: 0, cache: { read: 10, write: 3 } },
            cost: 0.001,
          },
        },
        effectiveModel: "claude-sonnet-fixture",
      });
      const request = JSON.parse(await readFile(evidence, "utf8"));
      expect(request.args).toEqual(
        expect.arrayContaining([
          "--print",
          "--restricted",
          "--safe-mode",
          "--no-session-persistence",
          "--strict-mcp-config",
          "Read,Glob,Grep",
          "dontAsk",
          "--json-schema",
        ]),
      );
      expect(request.prompt).toContain("Synthetic local context");
    } finally {
      await rm(evidence, { force: true });
    }
  });
});

async function repository(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "diffowl-claude-test-"));
  directories.push(directory);
  await execa("git", ["init", "-q"], { cwd: directory });
  await writeFile(join(directory, "sample.ts"), "export const value = 1;\n");
  await execa("git", ["add", "sample.ts"], { cwd: directory });
  return directory;
}

function execute(
  directory: string,
  mode: string,
  env: NodeJS.ProcessEnv = {},
  signal?: AbortSignal,
  effort?: string,
) {
  const review: ReviewOptions = {
    target: { kind: "staged" },
    directory,
    config: {
      ...DiffOwlConfigSchema.parse({}),
      timeout: REVIEW_LIMIT_MS / 1_000,
    },
    localContext: "Synthetic local context",
    depth: "default",
  };
  if (signal !== undefined) review.signal = signal;
  return createClaudeReviewExecutor({
    model: "sonnet",
    reasoningVariant: effort,
    command: {
      executable: process.execPath,
      prefixArgs: [fixture],
      env: { ...env, MOCK_CLAUDE_MODE: mode },
    },
    closeTimeoutMs: CLEANUP_LIMIT_MS,
  }).execute({ review });
}

async function readEvidence(path: string) {
  return JSON.parse(await readFile(path, "utf8"));
}

/** The fixture first records its request, then replaces it once the descendant is running. */
async function readDescendant(
  path: string,
): Promise<{ pid: number; descendant: number } | undefined> {
  const evidence = await readEvidence(path);
  return evidence.descendant ? evidence : undefined;
}

/** Works while the event loop is blocked, when Node has not yet collected the exited process. */
function hasExited(pid: number): boolean {
  try {
    return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
      .trim()
      .startsWith("Z");
  } catch (error) {
    // `ps` fails for a process that is gone, but also when it cannot run at all.
    if (isRunning(pid)) throw error;
    return true;
  }
}
