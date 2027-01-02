import { addAbortListener } from "node:events";
import { posix, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ServerDependencies } from "./server.js";
import { windowsOpenCodeExecutable } from "./windows-tools.js";

export const versionPattern = /\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?/;

// The first PowerShell and WMI launch on Windows can take several seconds, longer on a busy machine.
// This only stops a hung tool: it is not an estimate, and caller cancellation still wins.
export function listenerTimeoutMs(pid: number | undefined) {
  return process.platform === "win32" && pid === undefined ? 30_000 : 5000;
}

export function isTimeout(error: Error): boolean {
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (cause.name === "TimeoutError" || ("timedOut" in cause && cause.timedOut === true))
      return true;
  }
  return false;
}

export class DeletedListenerImageError extends Error {
  constructor(subject: string) {
    super(
      `${subject} has a deleted executable. If it is an OpenCode server, stop it and restart it with the installed version. Otherwise choose a different DiffOwl port.`,
    );
  }
}

// Credentials and automatic restarts require the installed executable in
// addition to an account-owned loopback socket.
export async function listenerProcessId(
  port: number,
  identity: "owner" | "installed" | { command: string },
  dependencies: ServerDependencies,
  signal: AbortSignal | undefined,
  { pid: expectedPid, clientPort }: { pid: number | undefined; clientPort?: number },
): Promise<number | null> {
  const run = async (command: string, args: string[]) =>
    (
      await inspectCommand(command, args, dependencies, signal, listenerTimeoutMs(expectedPid))
    ).trim();
  if (process.platform === "win32") {
    // Avoid the CIM class behind Get-NetTCPConnection. A cold check that used it
    // exceeded ten seconds on Windows CI, and netstat reports the same owners.
    const local = `127.0.0.1:${port}`;
    const peer = `127.0.0.1:${clientPort}`;
    const rows = await snapshotWithPeer(
      async () =>
        parseNetstat(await run("netstat", ["-ano", "-p", "TCP"])).filter(
          (row) => row.local === local,
        ),
      (table) => !clientPort || table.some((row) => row.remote === peer),
      signal,
    );
    const listeners = rows.filter((row) => row.listening);
    const pid = listeners[0]?.pid;
    if (
      !pid ||
      listeners.length !== 1 ||
      (expectedPid !== undefined && pid !== expectedPid) ||
      (clientPort && !rows.some((row) => row.remote === peer && row.pid === pid))
    )
      return null;
    let image = await dependencies.windowsProcessImage(pid, listenerTimeoutMs(expectedPid), signal);
    if (image === null) {
      // Without the helper, compare the same SIDs with one PowerShell launch per connection.
      const script = `
        $ErrorActionPreference = 'Stop'
        $proc = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'
        $owner = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid
        if ($owner.Sid -ne [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 1 }
        $proc.ExecutablePath`;
      image = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);
    }
    if (!image) return null;
    if (identity === "owner") return pid;
    return (await matchesOpenCodeImage(image, dependencies, signal, identity)) ? pid : null;
  }
  if (clientPort && expectedPid === undefined) {
    const listener = await listenerProcessId(port, identity, dependencies, signal, {
      pid: undefined,
    });
    if (!listener) return null;
    expectedPid = listener;
  }
  const endpoint = `127.0.0.1:${port}`;
  const expected = clientPort ? `${endpoint}->127.0.0.1:${clientPort}` : endpoint;
  const state = clientPort ? ["-p", String(expectedPid), "-sTCP:ESTABLISHED"] : ["-sTCP:LISTEN"];
  const snapshot = async () => {
    try {
      return (await run("lsof", ["-nP", "-a", "-i4TCP@" + endpoint, ...state, "-Fpun"])).split(
        "\n",
      );
    } catch (error) {
      signal?.throwIfAborted();
      // lsof exits 1 when no file matches the socket filter.
      if (clientPort && error instanceof Error && "exitCode" in error && error.exitCode === 1)
        return [];
      throw error;
    }
  };
  const fields = await snapshotWithPeer(
    snapshot,
    (current) => !clientPort || current.includes("n" + expected),
    signal,
  );
  const pids = fields.filter((field) => field.startsWith("p"));
  const pid = Number(pids[0]?.slice(1));
  if (
    pids.length !== 1 ||
    (expectedPid !== undefined && pid !== expectedPid) ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !process.geteuid ||
    !fields.includes("u" + process.geteuid()) ||
    !fields.includes("n" + expected)
  )
    return null;
  if (identity === "owner") return pid;
  // Inspect the process image independently of its self-reported argv.
  const image =
    process.platform === "darwin"
      ? (await run("lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"]))
          .split("\n")
          .find((field) => field.startsWith("n"))
          ?.slice(1)
      : await run("readlink", [`/proc/${pid}/exe`]);
  // Linux appends this suffix when the running executable was replaced. Its
  // image can no longer be verified, so never send credentials or stop it here.
  if (process.platform === "linux" && image?.endsWith(" (deleted)")) {
    throw new DeletedListenerImageError(`The listener on port ${port}`);
  }
  return image && (await matchesOpenCodeImage(image, dependencies, signal, identity)) ? pid : null;
}

// TCP connect can finish before a busy server calls accept(). Until then the
// tools may not list the socket. Callers keep the exact PID and port pair fixed.
async function snapshotWithPeer<T>(
  snapshot: () => Promise<T>,
  hasPeer: (current: T) => boolean,
  signal: AbortSignal | undefined,
): Promise<T> {
  let current = await snapshot();
  for (const delay of [25, 75, 150, 300]) {
    if (hasPeer(current)) break;
    await sleep(delay, undefined, { signal });
    current = await snapshot();
  }
  return current;
}

// Columns: Proto, Local Address, Foreign Address, State, PID. Windows translates the state,
// so recognize a listener by its foreign port, which is always 0.
export function parseNetstat(stdout: string) {
  return stdout.split(/\r?\n/).flatMap((line) => {
    const [protocol = "", local = "", remote = "", ...rest] = line.trim().split(/\s+/);
    const pid = Number(rest.at(-1));
    // `netstat -p tcpv6` labels IPv6 rows TCPv6; plain `-ano` rows are TCP with `[::]` endpoints.
    if (rest.length < 2 || !/^TCP(v6)?$/i.test(protocol) || !Number.isSafeInteger(pid)) return [];
    return [{ local, remote, listening: remote.endsWith(":0"), pid }];
  });
}

// npm installs a symlink on Unix and a command shim beside node_modules on Windows.
// Matching the canonical image prevents a same-named process from impersonating the CLI.
async function matchesOpenCodeImage(
  image: string,
  dependencies: ServerDependencies,
  signal: AbortSignal | undefined,
  identity: "installed" | { command: string },
): Promise<boolean> {
  const windows = process.platform === "win32";
  const paths = windows ? win32 : posix;
  if (!paths.isAbsolute(image)) return false;
  return withExecutableLookupDeadline(signal, async (check) => {
    let command: string | undefined;
    if (windows)
      command =
        identity === "installed" ? await dependencies.windowsOpenCode(check) : identity.command;
    else {
      try {
        command = (await inspectCommand("which", ["opencode"], dependencies, check))
          .split("\n")[0]
          ?.trim();
      } catch (error) {
        check.throwIfAborted();
        if (error instanceof Error && "exitCode" in error && error.exitCode === 1) return false;
        throw error;
      }
    }
    check.throwIfAborted();
    if (!command || !paths.isAbsolute(command)) return false;
    let executable = command;
    if (windows && win32.extname(command).toLowerCase() !== ".exe") {
      // Before authentication we only accept the OpenCode 2 package.
      executable = await windowsOpenCodeExecutable(command, 2, dependencies.access);
    }
    check.throwIfAborted();
    const [expected, actual] = await Promise.all([
      dependencies.realpath(executable),
      dependencies.realpath(image),
    ]);
    check.throwIfAborted();
    return paths.relative(expected, actual) === "";
  });
}

// Check the executable and arguments separately. A path or a later argument
// can itself contain "opencode serve".
export async function inspectServerArguments(
  pid: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<string[]> {
  const run = async (tool: string, ...args: string[]) => {
    const output = await inspectCommand(tool, args, dependencies, signal);
    if (!output.trim()) throw new Error("No process information returned.");
    return output;
  };
  const name = /^opencode(?:\.exe)?$/i;
  if (process.platform === "win32") {
    const command = (
      await run(
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-CimInstance Win32_Process -ErrorAction Stop -Filter 'ProcessId = ${pid}' | Select-Object -ExpandProperty CommandLine`,
      )
    ).trim();
    const executable = /^(?:"([^"]+)"|(\S+))\s+/.exec(command);
    if (!executable || !name.test(win32.basename(executable[1] ?? executable[2] ?? ""))) return [];
    return command.slice(executable[0].length).split(/\s+/);
  }

  const ps = (field: string) => run("ps", "-p", String(pid), "-o", field + "=");
  const linux = process.platform === "linux";
  const proc = "/proc/" + pid;
  const image = linux ? await run("readlink", proc + "/exe") : await ps("comm");
  if (linux && image.endsWith(" (deleted)")) throw new DeletedListenerImageError("Process " + pid);
  if (
    !name.test(posix.basename(image)) &&
    !(await matchesOpenCodeImage(image, dependencies, signal, "installed"))
  )
    return [];

  if (linux) {
    // argv[0] is chosen by the caller. Only the kernel image identifies the process.
    const argv = await run("cat", proc + "/cmdline");
    return argv.split("\0").slice(1, -1);
  }
  // macOS ps does not quote paths that contain spaces.
  const command = await ps("command");
  if (!command.startsWith(image + " ")) return [];
  return command.slice(image.length + 1).split(/\s+/);
}

export async function installedVersion(dependencies: ServerDependencies, signal?: AbortSignal) {
  try {
    const installation = await withExecutableLookupDeadline(signal, (check) =>
      inspectInstallation(dependencies, check),
    );
    return installation.version;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function inspectInstallation(dependencies: ServerDependencies, signal: AbortSignal) {
  const command =
    process.platform === "win32" ? await dependencies.windowsOpenCode(signal) : "opencode";
  return { command, version: await readVersion(command, dependencies, signal) };
}

export async function resolveServerCommand(dependencies: ServerDependencies, signal?: AbortSignal) {
  return withExecutableLookupDeadline(signal, async (check) => {
    const { command, version } = await inspectInstallation(dependencies, check);
    const major = supportedMajor(version);
    const executable =
      process.platform === "win32"
        ? await windowsOpenCodeExecutable(command, major, dependencies.access)
        : command;
    return { command: executable, major };
  });
}

async function readVersion(command: string, dependencies: ServerDependencies, signal: AbortSignal) {
  const stdout = await inspectCommand(command, ["--version"], dependencies, signal);
  return stdout.match(versionPattern)?.[0] ?? null;
}

const UPGRADE_TO_V2 =
  "Upgrade to OpenCode 2: https://github.com/gutierrezje/diffowl/blob/main/docs/how-to.md#upgrade-from-opencode-1";
export const OPENCODE_TOO_OLD = `Reviews need OpenCode 1.3.0 or later to keep the reviewer read-only. ${UPGRADE_TO_V2}`;
export const OPENCODE_1_DEPRECATED = `OpenCode 1 support is deprecated, and an upcoming DiffOwl release will remove it. ${UPGRADE_TO_V2}`;

/** Before 1.3.0, OpenCode stored a session's permissions but still ran plugin tools they deny. */
export function enforcesSessionPermissions(version: string | undefined): boolean {
  const [major = 0, minor = 0] = (version ?? "").split(".").map(Number);
  return major > 1 || (major === 1 && minor >= 3);
}

export function openCodeUpgradeNotice(version: string | undefined): string | undefined {
  if (!enforcesSessionPermissions(version)) return OPENCODE_TOO_OLD;
  return version?.startsWith("1.") ? OPENCODE_1_DEPRECATED : undefined;
}

export function supportedMajor(version: string | null): 1 | 2 {
  if (!version)
    throw new Error("Could not determine the installed OpenCode version. Use OpenCode 1 or 2.");
  if (version.startsWith("1.")) return 1;
  if (version.startsWith("2.")) return 2;
  throw new Error(`Unsupported OpenCode version ${version}. Use OpenCode 1 or 2.`);
}

// Filesystem operations cannot be cancelled. Bound the entire lookup so a
// stalled PATH entry or realpath cannot hold a connection open indefinitely.
async function withExecutableLookupDeadline<T>(
  signal: AbortSignal | undefined,
  lookup: (check: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeout = AbortSignal.timeout(5000);
  const check = signal ? AbortSignal.any([signal, timeout]) : timeout;
  check.throwIfAborted();
  let listener: Disposable | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    listener = addAbortListener(check, () => reject(check.reason));
  });
  try {
    const result = await Promise.race([cancelled, lookup(check)]);
    check.throwIfAborted();
    return result;
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export async function inspectCommand(
  command: string,
  args: string[],
  dependencies: ServerDependencies,
  signal?: AbortSignal,
  timeout = 5000,
): Promise<string> {
  signal?.throwIfAborted();
  try {
    const { stdout } = await dependencies.execa(command, args, {
      timeout,
      ...(signal && { cancelSignal: signal }),
    });
    signal?.throwIfAborted();
    return stdout ?? "";
  } catch (error) {
    // A cancelled inspection must not be mistaken for a missing tool or process.
    signal?.throwIfAborted();
    throw error;
  }
}
