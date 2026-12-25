import { lstat, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  sep,
  parse,
} from "node:path";
import { createInterface } from "node:readline";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { execa } from "execa";
import { RuntimeUnavailableError } from "../review/errors.js";
import {
  LAUNCH_FAILED_EXIT_CODE,
  LEFT_RUNNING_EXIT_CODE,
  launcherError,
  windowsJobCommand,
} from "./windows-job.js";

const MAX_COMMAND_OUTPUT_BYTES = 8_000_000;
export const MISSING_EXECUTABLE =
  "Antigravity executable was not found. Install `agy` and ensure it is on PATH.";
const MISSING_OVERRIDE =
  "Could not find the executable configured by DIFFOWL_ANTIGRAVITY_EXECUTABLE.";

/** A command failed and DiffOwl could not confirm that its processes stopped. */
export class AntigravityCleanupError extends AggregateError {
  /** Every cleanup that failed, for errors that report something else first. */
  readonly cleanupMessage: string;

  constructor(failure: Error, cleanup: Error) {
    // The cleanup can itself be the only thing that failed.
    const alone = failure === cleanup;
    super(
      alone ? [cleanup] : [failure, cleanup],
      alone ? cleanup.message : `${failure.message} Cleanup failed: ${cleanup.message}`,
    );
    this.cleanupMessage =
      failure instanceof AntigravityCleanupError && !alone
        ? `${failure.cleanupMessage} ${cleanup.message}`
        : cleanup.message;
  }
}

export interface AntigravityCommand {
  executable: string;
  prefixArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export function getAntigravityExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const executable = env["DIFFOWL_ANTIGRAVITY_EXECUTABLE"]?.trim() || "agy";
  // Behind a command shim, DiffOwl could only track the shell and not the CLI it starts.
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable))
    throw new Error("Antigravity needs the native agy.exe on Windows, not a command shim.");
  return executable;
}

async function resolveExecutable(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<string | null> {
  const executable = getAntigravityExecutable();
  const configured = process.env["DIFFOWL_ANTIGRAVITY_EXECUTABLE"]?.trim();
  if (process.platform !== "win32") {
    if (configured) return executable;
    // Leave permissions and the choice between several matches to the OS.
    return (await hasUnixExecutable(executable, env, signal)) ? executable : null;
  }
  // Execa would run a missing Windows command, or one with a shim, through cmd.exe.
  const file = extname(executable) ? executable : `${executable}.exe`;
  // An entry like \tools has no drive, so it would depend on the current one.
  const isFullPath = (path: string) => isAbsolute(path) && parse(path).root.length >= 3;
  const isName = basename(file) === file;
  // A relative path could select a file from the repository under review.
  if (!isName && !isFullPath(file))
    throw new Error("DIFFOWL_ANTIGRAVITY_EXECUTABLE must be the full path of agy.exe on Windows.");
  const candidates = isName
    ? (env["PATH"] ?? "")
        .split(delimiter)
        .map((entry) => entry.replace(/^"(.*)"$/, "$1"))
        .filter(isFullPath)
        .map((directory) => join(directory, file))
    : [file];
  for (const candidate of candidates) {
    signal.throwIfAborted();
    if ((await stat(candidate).catch(() => undefined))?.isFile()) return candidate;
  }
  if (configured) throw new Error(MISSING_OVERRIDE);
  return null;
}

async function hasUnixExecutable(
  executable: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  cwd?: string,
): Promise<boolean> {
  const candidates = executable.includes("/")
    ? [executable]
    : (env["PATH"] ?? "/usr/bin:/bin").split(delimiter).map((dir) => join(dir, executable));
  for (const candidate of candidates) {
    signal.throwIfAborted();
    // Relative paths refer to the private workspace, which may not exist yet.
    const file = isAbsolute(candidate) ? candidate : cwd && join(cwd, candidate);
    if (file && (await stat(file).catch(() => undefined))?.isFile()) return true;
  }
  return false;
}

// Checking a PATH entry on an unreachable network drive can take a long time.
function withAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolvePromise, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void work.then(resolvePromise, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
  });
}

export function antigravityEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const windows = process.platform === "win32";
  // Windows variable names ignore case. PowerShell supplies Path, Git Bash supplies PATH.
  const normalize = (key: string) => (windows ? key.toUpperCase() : key);
  const names = [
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
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
  ];
  const allowed = new Map(names.map((name) => [normalize(name), name]));
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries({ ...process.env, ...overrides })) {
    const name = allowed.get(normalize(key)) ?? (key.startsWith("LC_") ? key : undefined);
    if (value !== undefined && name) environment[name] = value;
  }
  environment["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true";
  return environment;
}

/** A missing CLI is quiet. A failed start is informational, but a failed cleanup is fatal. */
export async function getInstalledAntigravityVersion(): Promise<string | null> {
  // On Windows this includes the first PowerShell start, which can be slow on a busy machine.
  const signal = AbortSignal.timeout(process.platform === "win32" ? 30_000 : 5_000);
  const env = antigravityEnvironment();
  let cwd: string | undefined;
  let result: Awaited<ReturnType<typeof runCommand>> | Error;
  try {
    // Check for agy before requiring a usable temporary directory.
    const executable = await withAbort(resolveExecutable(env, signal), signal);
    if (!executable) return null;
    cwd = await createAntigravityWorkspace();
    // Runtime discovery needs neither the user's profile nor their sign-in.
    env["HOME"] = cwd;
    env["USERPROFILE"] = cwd;
    result = await runCommand({ executable }, ["--version"], cwd, env, signal);
  } catch (error) {
    result = error instanceof Error ? error : new Error(String(error));
  }
  const removalError =
    cwd && (await removeAntigravityWorkspace(cwd).catch((error: Error) => error));
  // A process that is still running can also be why removal failed.
  if (result instanceof AntigravityCleanupError)
    throw removalError ? new AntigravityCleanupError(result, removalError) : result;
  if (removalError) throw removalError;
  if (result instanceof Error) {
    const message = result === signal.reason ? "agy --version timed out." : result.message;
    throw new RuntimeUnavailableError(message, { cause: result });
  }
  if (process.platform !== "win32" && result.code === "ENOENT") {
    if (process.env["DIFFOWL_ANTIGRAVITY_EXECUTABLE"]?.trim())
      throw new RuntimeUnavailableError(MISSING_OVERRIDE);
    return null;
  }
  if (result.failed) {
    // The executable's output can include private data.
    const reason =
      result.exitCode !== undefined
        ? `exited with code ${result.exitCode}`
        : `failed${result.code ? ` (${result.code})` : ""}`;
    throw new RuntimeUnavailableError(`agy --version ${reason}.`);
  }
  return result.stdout.match(/\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0] ?? null;
}

export async function createAntigravityWorkspace(...repositories: string[]) {
  const root = await realpath(tmpdir());
  for (const repository of repositories) {
    const path = relative(await realpath(repository), root);
    if (!path || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`))) {
      throw new Error("Antigravity needs a temporary directory outside the reviewed repository.");
    }
  }
  // On Windows this directory is usually inside the user's profile. A review isolates itself there.
  if (process.platform !== "win32") await checkAncestorCustomizations(root);
  return mkdtemp(join(root, "diffowl-agy-"));
}

// The errors that rm itself would retry.
const TRANSIENT_REMOVAL_ERRORS = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);

export async function removeAntigravityWorkspace(directory: string): Promise<void> {
  // Windows can briefly hold a directory open after the process using it exits. The retries built
  // into rm multiply with each nested directory and can take minutes.
  const deadline = performance.now() + 4_000;
  for (;;) {
    try {
      return await rm(directory, { recursive: true, force: true });
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (!TRANSIENT_REMOVAL_ERRORS.has(code) || performance.now() >= deadline) throw error;
    }
    await delay(100);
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
          "Antigravity temporary workspace has inherited customizations. Set TMPDIR to a directory with no agent configuration in it or its parents.",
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
  const windows = process.platform === "win32";
  const executable =
    command?.executable ??
    (windows
      ? await withAbort(resolveExecutable(env, signal), signal)
      : getAntigravityExecutable());
  if (!executable) throw new Error(MISSING_EXECUTABLE);
  const direct = {
    executable,
    args: [...(command?.prefixArgs ?? []), ...args],
    cwd,
    env,
  };
  signal.throwIfAborted();
  const launch = windows ? windowsJobCommand(direct) : direct;
  const childOptions = {
    cwd: launch.cwd,
    env: launch.env,
    extendEnv: false,
    cancelSignal: signal,
    reject: false,
    detached: !windows,
    buffer: !onLine,
    maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
    forceKillAfterDelay: 1_000,
    // The Windows launcher reports its own errors there.
    stderr: onLine && !windows ? ("ignore" as const) : ("pipe" as const),
  };
  if (input !== undefined) Object.assign(childOptions, { input });
  const child = execa(launch.executable, launch.args, childOptions);
  let errorTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    errorTail = (errorTail + chunk.toString()).slice(-2_000);
  });
  const completion = child.then((exit) => exit);
  void completion.catch(() => undefined);
  let stopping: Promise<unknown> | undefined;
  const stopGroup = () => {
    if (child.pid === undefined) return Promise.resolve();
    if (windows) child.kill("SIGKILL");
    stopping ??= windows ? confirmJobStopped(completion) : stopProcessGroup(child.pid, completion);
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
    if (windows && exit.exitCode === LAUNCH_FAILED_EXIT_CODE)
      throw new Error(`Could not run Antigravity in a Windows job. ${launcherError(errorTail)}`);
    const left = windows
      ? exit.exitCode === LEFT_RUNNING_EXIT_CODE
      : child.pid !== undefined && processGroupAlive(child.pid);
    if (left) throw new Error("Antigravity left running descendants after exit.");
    signal.throwIfAborted();
    // execve also returns ENOENT when the file exists but its interpreter is missing.
    if (
      !windows &&
      exit.code === "ENOENT" &&
      (await withAbort(hasUnixExecutable(executable, env, signal, cwd), signal))
    )
      throw new Error(
        "Found agy but could not start it. Its interpreter or dynamic loader may be missing.",
      );
    return {
      failed: exit.failed,
      code: exit.code,
      exitCode: exit.exitCode,
      stdout: exit.stdout ?? "",
      stderr: exit.stderr ?? "",
    };
  } catch (error) {
    const cause = signal.aborted ? signal.reason : error;
    const failure = cause instanceof Error ? cause : new Error(String(cause));
    const cleanupError = await stopGroup().then(
      () => undefined,
      (cause: Error) => cause,
    );
    if (cleanupError) throw new AntigravityCleanupError(failure, cleanupError);
    throw failure;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

// Windows stops the whole job when the launcher ends. The output closes only once no process has it.
async function confirmJobStopped(completion: Promise<unknown>): Promise<void> {
  const timeout = new AbortController();
  const settled = () => timeout.abort();
  void completion.then(settled, settled);
  const expired = await delay(5_000, true, { signal: timeout.signal }).catch(() => false);
  if (expired) throw new Error("Could not confirm Antigravity process shutdown.");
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
