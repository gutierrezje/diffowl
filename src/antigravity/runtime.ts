import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { execa } from "execa";

const MAX_COMMAND_OUTPUT_BYTES = 8_000_000;

export interface AntigravityCommand {
  executable: string;
  prefixArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export function getAntigravityExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return env["DIFFOWL_ANTIGRAVITY_EXECUTABLE"]?.trim() || "agy";
}

export function antigravityEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const allowed = new Set([
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMP",
    "TMPDIR",
    "TEMP",
    "LANG",
    "TERM",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
  ]);
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries({ ...process.env, ...overrides })) {
    if (value !== undefined && (allowed.has(key) || key.startsWith("LC_"))) {
      environment[key] = value;
    }
  }
  environment["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true";
  return environment;
}

export async function getInstalledAntigravityVersion(): Promise<string | null> {
  if (process.platform === "win32") return null;
  try {
    const cwd = await createAntigravityWorkspace();
    try {
      // Runtime discovery needs neither the user's profile nor their sign-in.
      const env = antigravityEnvironment({ HOME: cwd, USERPROFILE: cwd });
      const result = await runCommand(
        undefined,
        ["--version"],
        cwd,
        env,
        AbortSignal.timeout(5_000),
      );
      if (result.failed) return null;
      return result.stdout.match(/\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0] ?? null;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  } catch {
    return null;
  }
}

export async function createAntigravityWorkspace(repository?: string) {
  const root = await realpath(tmpdir());
  if (repository) {
    const path = relative(await realpath(repository), root);
    if (!path || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`))) {
      throw new Error("Antigravity needs a temporary directory outside the reviewed repository.");
    }
  }
  await checkAncestorCustomizations(root);
  return mkdtemp(join(root, "diffowl-agy-"));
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

export async function runCommand(
  command: AntigravityCommand | undefined,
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
    buffer: !onLine,
    maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
    forceKillAfterDelay: 1_000,
    stderr: onLine ? ("ignore" as const) : ("pipe" as const),
  };
  if (input !== undefined) Object.assign(childOptions, { input });
  const child = execa(
    command?.executable ?? getAntigravityExecutable(),
    [...(command?.prefixArgs ?? []), ...args],
    childOptions,
  );
  const completion = child.then((exit) => exit);
  void completion.catch(() => undefined);
  let stopping: Promise<void> | undefined;
  const stopGroup = () => {
    if (child.pid === undefined) return Promise.resolve();
    stopping ??= stopProcessGroup(child.pid, completion);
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
      let size = 0;
      const bounded = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          if (size > MAX_COMMAND_OUTPUT_BYTES) {
            callback(new Error("Antigravity exceeded the streamed output limit."));
            return;
          }
          callback(null, chunk);
        },
      });
      const piping = pipeline(child.stdout, bounded);
      const lines = createInterface({ input: bounded, crlfDelay: Infinity, signal });
      // Readline does not forward input errors through its async iterator.
      void piping.catch(() => lines.close());
      try {
        for await (const line of lines) {
          if (line.trim()) await onLine(line);
        }
        signal.throwIfAborted();
        await piping;
      } finally {
        lines.close();
        bounded.destroy();
      }
    }
    const exit = await Promise.race([completion, aborted]);
    if (child.pid !== undefined && processGroupAlive(child.pid)) {
      throw new Error("Antigravity left running descendants in its process group after exit.");
    }
    signal.throwIfAborted();
    return {
      failed: exit.failed,
      code: exit.code,
      exitCode: exit.exitCode,
      stdout: exit.stdout ?? "",
      stderr: exit.stderr ?? "",
    };
  } catch (error) {
    const failure = signal.aborted ? signal.reason : error;
    const cleanupError = await stopGroup().catch((cause: Error) => cause);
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

function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

async function stopProcessGroup(pid: number, completion: Promise<unknown>): Promise<void> {
  let killError: unknown;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) killError = error;
  }

  // Reaping the direct child and terminating the rest of the group can finish in either order.
  let exited = false;
  const markExited = () => {
    exited = true;
  };
  void completion.then(markExited, markExited);
  const deadline = performance.now() + 5_000;
  while (!exited || processGroupAlive(pid)) {
    if (performance.now() >= deadline) {
      throw new Error("Could not confirm Antigravity process group shutdown.", {
        cause: killError,
      });
    }
    await delay(20);
  }
  if (killError) throw killError;
}
