import { addAbortListener } from "node:events";
import { posix, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ServerDependencies } from "./server.js";
import { windowsOpenCodeExecutable } from "./windows-tools.js";

export const versionPattern = /\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?/;

// Starting the Windows TCP CIM provider can take more than five seconds.
// Only the first inspection needs this allowance. Caller cancellation still wins.
export function listenerTimeoutMs(pid: number | undefined) {
  return process.platform === "win32" && pid === undefined ? 10_000 : 5000;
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
  identity: "owner" | "installed" | "restart",
  dependencies: ServerDependencies,
  signal: AbortSignal | undefined,
  { pid: expectedPid, clientPort }: { pid: number | undefined; clientPort?: number },
): Promise<number | null> {
  const run = async (command: string, args: string[]) =>
    (
      await inspectCommand(command, args, dependencies, signal, listenerTimeoutMs(expectedPid))
    ).trim();
  if (process.platform === "win32") {
    // Two PowerShell launches can exhaust the connection deadline. Check both
    // endpoints in a single snapshot of the CIM table behind Get-NetTCPConnection.
    const script = `
      $ErrorActionPreference = 'Stop'
      $sockets = @(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter "LocalPort = ${port} AND LocalAddress = '127.0.0.1'")
      $listeners = @($sockets | Where-Object { $_.State -eq [System.Net.NetworkInformation.TcpState]::Listen })
      if ($listeners.Count -ne 1) { exit 1 }
      $clientPort = ${clientPort ?? 0}
      if ($clientPort) {
        $peers = @($sockets | Where-Object {
          $_.State -eq [System.Net.NetworkInformation.TcpState]::Established -and
          $_.RemoteAddress -eq '127.0.0.1' -and $_.RemotePort -eq $clientPort
        })
        if ($peers.Count -ne 1 -or $peers[0].OwningProcess -ne $listeners[0].OwningProcess) { exit 1 }
      }
      $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $listeners[0].OwningProcess)
      $owner = Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid
      if ($owner.Sid -ne [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 1 }
      $proc.ProcessId
      $proc.ExecutablePath`;
    const [id, image] = (
      await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script])
    ).split(/\r?\n/);
    const pid = Number(id);
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !image ||
      (expectedPid !== undefined && pid !== expectedPid)
    )
      return null;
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
  let fields = await snapshot();
  // TCP connect can finish before a busy server calls accept(). Until then
  // lsof cannot see the socket. Keep the exact PID and port pair fixed.
  if (clientPort) {
    for (const delay of [25, 75, 150, 300]) {
      if (fields.includes("n" + expected)) break;
      await sleep(delay, undefined, { signal });
      fields = await snapshot();
    }
  }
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

// npm installs a symlink on Unix and a command shim beside node_modules on Windows.
// Matching the canonical image prevents a same-named process from impersonating the CLI.
async function matchesOpenCodeImage(
  image: string,
  dependencies: ServerDependencies,
  signal: AbortSignal | undefined,
  identity: "installed" | "restart",
): Promise<boolean> {
  const windows = process.platform === "win32";
  const paths = windows ? win32 : posix;
  if (!paths.isAbsolute(image)) return false;
  return withExecutableLookupDeadline(signal, async (check) => {
    let command: string | undefined;
    if (windows) command = await dependencies.windowsOpenCode(check);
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
      const major =
        identity === "restart"
          ? supportedMajor(await readVersion(command, dependencies, check))
          : 2;
      executable = await windowsOpenCodeExecutable(command, major, dependencies.access);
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
  if (process.platform === "linux") {
    const proc = "/proc/" + pid;
    const image = await run("readlink", proc + "/exe");
    if (image.endsWith(" (deleted)")) throw new DeletedListenerImageError("Process " + pid);
    if (
      !name.test(posix.basename(image)) &&
      !(await matchesOpenCodeImage(image, dependencies, signal, "restart"))
    )
      return [];
    // argv[0] is chosen by the caller. Only the kernel image identifies the process.
    const argv = await run("cat", proc + "/cmdline");
    return argv.split("\0").slice(1, -1);
  }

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

  // macOS ps does not quote paths that contain spaces.
  const ps = (field: string) => run("ps", "-p", String(pid), "-o", field + "=");
  const image = await ps("comm");
  if (!name.test(posix.basename(image))) return [];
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
