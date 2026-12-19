import { execa } from "execa";
import { addAbortListener } from "node:events";
import { existsSync } from "node:fs";
import { access, readFile, realpath, writeFile, unlink } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { z } from "zod";
import { ensureDiffOwlDir, getDiffOwlDir } from "../config.js";
import { type ChildEnvironment, childEnvironment } from "../git/environment.js";
import { BoundaryValueSchema, type BoundaryValue } from "./wire.js";
import { windowsOpenCode, windowsOpenCodeExecutable, windowsSystemTool } from "./windows-tools.js";
import type { VerifiedTransport } from "./connection.js";
import { createV2ServerEnvironment, v2Headers } from "./v2-server.js";

const HEALTH_TIMEOUT_MS = 2000;
const STARTUP_WAIT_MS = 3000;
const MAX_RETRIES = 10;
// OpenCode 2 can take over 40 seconds to release its listener after an interrupted review.
const PORT_RELEASE_WAIT_MS = 60_000;
const PORT_RELEASE_POLL_MS = 200;

const versionPattern = /\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?/;
const ServerHealthResponseSchema = z.object({
  healthy: z.boolean(),
  version: z.string().optional(),
});
const ProcessErrorSchema = z.object({ code: BoundaryValueSchema.optional() });

export interface ServerDependencies {
  pinListener?: boolean;
  fetch: (
    input: string,
    init?: { signal: AbortSignal; headers?: Record<string, string>; transport?: typeof fetch },
  ) => Promise<ServerResponse>;
  execa: (command: string, args?: string[], options?: ServerCommandOptions) => ServerCommandResult;
  existsSync: (path: string) => boolean;
  windowsOpenCode: (signal?: AbortSignal) => Promise<string>;
  access: (path: string) => Promise<void>;
  realpath: (path: string) => Promise<string>;
  readFile: (path: string, encoding: "utf-8") => Promise<string>;
  writeFile: (path: string, data: string, encoding: "utf-8") => Promise<void>;
  unlink: (path: string) => Promise<void>;
  ensureDiffOwlDir: () => Promise<string>;
  getDiffOwlDir: () => string;
  kill: (pid: number, signal: NodeJS.Signals | 0) => boolean;
}

type ServerResponse = { ok: boolean; status?: number; json: () => Promise<BoundaryValue> };
type ServerCommandOptions = Partial<ChildEnvironment> & {
  timeout?: number;
  cancelSignal?: AbortSignal;
  detached?: boolean;
  stdio?: "ignore";
  cleanup?: boolean;
};
type ServerCommandResult = Promise<{ stdout: string | undefined }> & {
  pid?: number;
  unref?: () => void;
  kill?: (signal: NodeJS.Signals) => boolean;
};

const defaultDependencies: ServerDependencies = {
  fetch: async (input, init) => {
    const { transport = fetch, ...request } = init ?? {};
    const response = await transport(input, { ...request, redirect: "manual" });
    return {
      ok: response.ok,
      status: response.status,
      json: async () => BoundaryValueSchema.parse(await response.json()),
    };
  },
  execa: (command, args, options) =>
    execa(process.platform === "win32" ? windowsSystemTool(command) : command, args, options),
  windowsOpenCode: (signal) => windowsOpenCode(undefined, access, signal),
  access,
  existsSync: (path) => existsSync(path),
  realpath,
  readFile: (path, encoding) => readFile(path, encoding),
  writeFile: (path, data, encoding) => writeFile(path, data, encoding),
  unlink: (path) => unlink(path),
  ensureDiffOwlDir: () => ensureDiffOwlDir(),
  getDiffOwlDir: () => getDiffOwlDir(),
  kill: (pid, signal) => process.kill(pid, signal),
};

export const pinnedServerDependencies: ServerDependencies = {
  ...defaultDependencies,
  pinListener: true,
};

export type ServerHealth = {
  healthy: boolean;
  version?: string;
  authenticationRequired?: boolean;
  listenerPid?: number;
  verifiedV1?: VerifiedTransport;
  verifiedV2?: { port: number; pid: number; authenticated: boolean; transport: typeof fetch };
};

const v2Info = z.object({ version: z.string().regex(/^2\./), pid: z.number().int().positive() });
const v2Challenge = z.object({ _tag: z.literal("UnauthorizedError"), message: z.string() });
const denied = { healthy: false, authenticationRequired: true };

type ListenerProbe = {
  pid?: number;
  inspecting?: boolean;
  signal: AbortSignal | undefined;
};

// Starting the Windows TCP CIM provider can take more than five seconds.
// Only the first inspection needs this allowance. Caller cancellation still wins.
function listenerTimeoutMs(pid: number | undefined) {
  return process.platform === "win32" && pid === undefined ? 10_000 : 5000;
}

class DeletedListenerImageError extends Error {
  constructor(port: number) {
    super(
      `The listener on port ${port} has a deleted executable. If it is an OpenCode server, stop it and restart it with the installed version. Otherwise choose a different DiffOwl port.`,
    );
  }
}

/** The legacy health route can identify v1, but cannot authorize a v2 connection. */
export async function getServerHealth(
  port: number,
  dependencies: ServerDependencies = defaultDependencies,
  signal?: AbortSignal,
): Promise<ServerHealth | null> {
  signal?.throwIfAborted();
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  let preserveListener = false;
  const probe: ListenerProbe = { signal };
  const unavailable = () => {
    if (preserveListener) return denied;
    return probe.pid ? { healthy: false, listenerPid: probe.pid } : null;
  };
  try {
    const fetchHealth = (
      path: string,
      auth?: { headers?: Record<string, string>; transport: typeof fetch },
    ) => {
      const timeout = AbortSignal.timeout(auth ? listenerTimeoutMs(probe.pid) : HEALTH_TIMEOUT_MS);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const url = `http://127.0.0.1:${port}${path}`;
      return dependencies.fetch(url, { signal: requestSignal, ...auth });
    };
    // Pin the very first legacy health request. A same-version replacement
    // during the CLI version check must never become the review's peer.
    const legacyTransport = dependencies.pinListener
      ? await listenerTransport(port, "owner", dependencies, probe)
      : undefined;
    const res = await fetchHealth(
      "/global/health",
      legacyTransport && { transport: legacyTransport.fetch },
    );
    preserveListener =
      res.ok || (res.status !== undefined && res.status >= 300 && res.status < 500);
    if (res.ok) {
      const legacy = ServerHealthResponseSchema.safeParse(await res.json().catch(() => null));
      if (legacy.success) {
        const { healthy, version } = legacy.data;
        if (version !== undefined && version.match(versionPattern)?.[0] !== version) return denied;
        if (version === undefined || version.startsWith("1.")) {
          probe.signal = undefined;
          const health: ServerHealth = { healthy };
          if (version !== undefined) health.version = version;
          if (probe.pid) health.listenerPid = probe.pid;
          if (legacyTransport && probe.pid) health.verifiedV1 = legacyTransport;
          return health;
        }
        if (!version.startsWith("2.")) return denied;
      }
    }

    signal?.throwIfAborted();
    const response = await fetchHealth("/api/info");
    if (response.status !== undefined && response.status >= 300 && response.status < 500)
      preserveListener = true;
    const body = await response.json().catch(() => null);
    signal?.throwIfAborted();
    const challenge = response.status === 401 && v2Challenge.safeParse(body).success;
    let info = v2Info.safeParse(response.ok ? body : null);
    if (!challenge && !info.success) return unavailable();
    preserveListener = true;
    const pid = await listenerProcessId(port, "installed", dependencies, signal, {
      pid: probe.pid,
    });
    signal?.throwIfAborted();
    if (!pid || (probe.pid && pid !== probe.pid)) return denied;
    probe.pid = pid;
    const { fetch: transport } = await listenerTransport(port, "installed", dependencies, probe);
    if (challenge) {
      const headers = await v2Headers(port);
      if (!headers["authorization"]) return denied;
      const authenticated = await fetchHealth("/api/info", { headers, transport });
      if (!authenticated.ok) return denied;
      info = v2Info.safeParse(await authenticated.json());
    }
    if (!info.success || info.data.pid !== pid) return denied;
    // Cleanup reuses this transport and may reconnect after the review was cancelled.
    probe.signal = undefined;
    return {
      healthy: true,
      version: info.data.version,
      verifiedV2: { port, pid, authenticated: challenge, transport },
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DeletedListenerImageError) throw error;
    if (probe.inspecting) {
      const tool = process.platform === "win32" ? "PowerShell" : "lsof";
      throw new Error(
        `Could not verify the OpenCode listener on port ${port}. Check that ${tool} is installed and your account owns the loopback listener.`,
        { cause: error },
      );
    }
    return unavailable();
  }
}

async function listenerTransport(
  port: number,
  identity: "owner" | "installed",
  dependencies: ServerDependencies,
  probe: ListenerProbe,
) {
  const { createVerifiedTransport } = await import("./connection.js");
  return createVerifiedTransport(port, async (clientPort) => {
    const timeout = AbortSignal.timeout(listenerTimeoutMs(probe.pid));
    const check = probe.signal ? AbortSignal.any([probe.signal, timeout]) : timeout;
    probe.inspecting = true;
    const pid = await listenerProcessId(port, identity, dependencies, check, {
      pid: probe.pid,
      clientPort,
    });
    if (!pid || (probe.pid !== undefined && pid !== probe.pid)) return false;
    probe.pid = pid;
    probe.inspecting = false;
    return true;
  });
}

// Credentials and automatic restarts require the installed executable in
// addition to an account-owned loopback socket.
async function listenerProcessId(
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
    if (!Number.isSafeInteger(pid) || pid <= 0 || !image) return null;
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
      await sleep(delay, signal);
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
    throw new DeletedListenerImageError(port);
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
    const command = windows
      ? await dependencies.windowsOpenCode(check)
      : (await inspectCommand("which", ["opencode"], dependencies, check)).split("\n")[0]?.trim();
    check.throwIfAborted();
    if (!command || !paths.isAbsolute(command)) return false;
    let executable = command;
    if (windows) {
      let layout: "v1" | "v2" = "v2";
      if (identity === "restart" && win32.extname(command).toLowerCase() !== ".exe") {
        const output = await inspectCommand(command, ["--version"], dependencies, check);
        const version = output.match(versionPattern)?.[0];
        if (!version || !/^[12]\./.test(version)) return false;
        if (version.startsWith("1.")) layout = "v1";
      }
      executable = await windowsOpenCodeExecutable(
        command,
        dependencies.access,
        check,
        layout,
        dependencies.realpath,
      );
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

/**
 * Read the installed OpenCode CLI version from PATH.
 */
export async function getInstalledOpencodeVersion(
  dependencies: ServerDependencies = defaultDependencies,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    return (
      await withExecutableLookupDeadline(signal, (check) =>
        inspectInstallation(dependencies, check),
      )
    ).version;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function inspectInstallation(dependencies: ServerDependencies, signal: AbortSignal) {
  signal.throwIfAborted();
  const command =
    process.platform === "win32" ? await dependencies.windowsOpenCode(signal) : "opencode";
  signal.throwIfAborted();
  const stdout = await inspectCommand(command, ["--version"], dependencies, signal);
  const version = stdout.match(versionPattern)?.[0] ?? null;
  return { command, version };
}

async function inspectCommand(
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

/** Keep the verified transport with the listener that passed the health check. */
export async function getRunningServer(
  port: number,
  dependencies: ServerDependencies = defaultDependencies,
  signal?: AbortSignal,
): Promise<ServerHealth | null> {
  const health = await checkServerAccess(port, dependencies, signal);
  return health?.healthy ? health : null;
}

async function checkServerAccess(
  port: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
) {
  const health = await getServerHealth(port, dependencies, signal);
  signal?.throwIfAborted();
  if (health?.authenticationRequired) {
    throw new Error(
      `Could not verify or authenticate the OpenCode server on port ${port}. Check the listener and set OPENCODE_PASSWORD for that server.`,
    );
  }
  return health;
}

/**
 * Ensure an OpenCode server is running. Connects to existing or spawns new.
 * Restarts a stale listener when its reported version differs from the CLI.
 */
export async function ensureServer(
  port: number,
  dependencies: ServerDependencies = defaultDependencies,
  signal?: AbortSignal,
): Promise<ServerHealth> {
  const pinned = { ...dependencies, pinListener: true };
  const health = await checkServerAccess(port, pinned, signal);
  if (health?.healthy) {
    const cliVersion = await getInstalledOpencodeVersion(dependencies, signal);
    signal?.throwIfAborted();
    if (cliVersion && !/^[12]\./.test(cliVersion)) {
      throw new Error(`Unsupported OpenCode version ${cliVersion}. Use OpenCode 1 or 2.`);
    }
    if (!health.version || !cliVersion || health.version === cliVersion) return health;
  }
  const expectedPid = health?.listenerPid ?? health?.verifiedV2?.pid;
  if (
    expectedPid !== undefined &&
    (await stopListenerForRestart(port, expectedPid, dependencies, signal))
  ) {
    await waitUntilPortFree(port, dependencies, signal);
  } else if (health?.healthy) {
    throw new Error(`Could not locate or stop stale OpenCode server on port ${port}.`);
  } else if (await isPortListening(port, dependencies, signal)) {
    throw new Error(
      `Port ${port} is already in use by a non-OpenCode process. Stop that process or configure a different DiffOwl server port.`,
    );
  }

  signal?.throwIfAborted();
  const spawned = await spawnServer(port, dependencies, signal);

  try {
    for (let i = 0; i <= MAX_RETRIES; i++) {
      await sleep(i === MAX_RETRIES ? STARTUP_WAIT_MS : STARTUP_WAIT_MS / MAX_RETRIES, signal);
      const running = await getRunningServer(port, pinned, signal);
      if (running) return running;
    }

    throw new Error(
      `Failed to start OpenCode server on port ${port}. Is opencode installed? (npm i -g opencode-ai)`,
    );
  } catch (error) {
    // The detached server can already be serving another checkout between
    // probes. Cancelling this caller only ends its wait for readiness.
    signal?.throwIfAborted();
    await cleanupFailedStart(spawned.child, dependencies);
    throw error;
  }
}

/**
 * Spawn opencode serve as a detached background process
 */
async function spawnServer(
  port: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<{ child: ServerCommandResult }> {
  const dir = await dependencies.ensureDiffOwlDir();
  const pidFile = join(dir, "server.pid");

  const { command, version } = await withExecutableLookupDeadline(signal, async (check) => {
    const installation = await inspectInstallation(dependencies, check);
    if (
      process.platform !== "win32" ||
      !installation.version ||
      !/^[12]\./.test(installation.version)
    ) {
      return installation;
    }
    const command = await windowsOpenCodeExecutable(
      installation.command,
      dependencies.access,
      check,
      installation.version.startsWith("1.") ? "v1" : "v2",
      dependencies.realpath,
    );
    return { ...installation, command };
  });
  if (!version)
    throw new Error("Could not determine the installed OpenCode version. Use OpenCode 1 or 2.");
  if (!/^[12]\./.test(version)) {
    throw new Error(`Unsupported OpenCode version ${version}. Use OpenCode 1 or 2.`);
  }
  const v2 = version.startsWith("2.");
  signal?.throwIfAborted();
  const environment = v2 ? await createV2ServerEnvironment(port) : {};
  let subprocess: ServerCommandResult | undefined;
  try {
    signal?.throwIfAborted();
    subprocess = dependencies.execa(command, ["serve", "--port", String(port)], {
      detached: true,
      stdio: "ignore",
      cleanup: false,
      // The server outlives this review and serves later ones in other directories.
      ...childEnvironment("none", environment),
    });
    // Detached startup failures are reported by ensureServer's health check.
    void subprocess.catch(() => {});
    if (subprocess.pid) await dependencies.writeFile(pidFile, String(subprocess.pid), "utf-8");
    subprocess.unref?.();
    return { child: subprocess };
  } catch (error) {
    if (subprocess) await cleanupFailedStart(subprocess, dependencies);
    throw error;
  }
}

async function cleanupFailedStart(child: ServerCommandResult, dependencies: ServerDependencies) {
  // Signal only the child we launched. A failed inspection cannot establish
  // the identity of a replacement process on the same port.
  try {
    child.kill?.("SIGTERM");
  } catch {}
  const pid = child.pid;
  const pidFile = join(dependencies.getDiffOwlDir(), "server.pid");
  if (
    pid !== undefined &&
    (await dependencies.readFile(pidFile, "utf-8").catch(() => "")) === String(pid)
  ) {
    await dependencies.unlink(pidFile).catch(() => {});
  }
}

/**
 * PID that `spawnServer` last recorded for this checkout, or null when none is recorded.
 * Comparing it before and after an operation shows whether that operation spawned a server.
 */
export async function readManagedServerPid(
  dependencies: ServerDependencies = defaultDependencies,
): Promise<string | null> {
  const pidFile = join(dependencies.getDiffOwlDir(), "server.pid");
  if (!dependencies.existsSync(pidFile)) return null;
  return dependencies.readFile(pidFile, "utf-8").catch(() => null);
}

/**
 * Stop the OpenCode server on the configured port.
 * Only an explicit stop can fall back to the managed PID file.
 */
export async function stopServer(
  port: number,
  dependencies: ServerDependencies = defaultDependencies,
  signal?: AbortSignal,
): Promise<boolean> {
  if (await stopManagedServer(dependencies, signal)) {
    await waitUntilPortFree(port, dependencies, signal);
    return true;
  }

  const listenerPid = await findOpencodeListenerPid(port, dependencies, signal);
  signal?.throwIfAborted();
  if (listenerPid === null) {
    return false;
  }

  const isOpencode = await isOpencodeProcess(listenerPid, dependencies, signal);
  signal?.throwIfAborted();
  if (!isOpencode) return false;

  try {
    dependencies.kill(listenerPid, "SIGTERM");
  } catch {
    return false;
  }

  await cleanupPidFile(dependencies);
  await waitUntilPortFree(port, dependencies, signal);
  return true;
}

async function stopManagedServer(
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const dir = dependencies.getDiffOwlDir();
  const pidFile = join(dir, "server.pid");

  if (!dependencies.existsSync(pidFile)) {
    return false;
  }

  let pid: number;
  try {
    pid = parseInt(await dependencies.readFile(pidFile, "utf-8"), 10);
  } catch {
    signal?.throwIfAborted();
    try {
      await dependencies.unlink(pidFile);
    } catch {}
    return false;
  }

  signal?.throwIfAborted();
  try {
    dependencies.kill(pid, 0);
  } catch {
    try {
      await dependencies.unlink(pidFile);
    } catch {}
    return false;
  }

  const isOpencode = await isOpencodeProcess(pid, dependencies, signal);
  signal?.throwIfAborted();
  if (!isOpencode) {
    try {
      await dependencies.unlink(pidFile);
    } catch {}
    return false;
  }

  try {
    dependencies.kill(pid, "SIGTERM");
  } catch {
    return false;
  }

  try {
    await dependencies.unlink(pidFile);
  } catch {}

  return true;
}

async function stopListenerForRestart(
  port: number,
  expectedPid: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<boolean> {
  const listenerPid = await findOpencodeListenerPid(port, dependencies, signal, expectedPid);
  signal?.throwIfAborted();
  if (listenerPid === null) {
    return false;
  }

  // A reset is not an OpenCode handshake. A command line mentioning
  // "opencode" can belong to a proxy or a different application.
  const installed = await listenerProcessId(port, "restart", dependencies, signal, {
    pid: expectedPid,
  });
  signal?.throwIfAborted();
  if (installed !== expectedPid) {
    throw new Error(
      `Cannot verify the OpenCode executable on port ${port}. Stop the previous server manually or choose another port.`,
    );
  }

  try {
    dependencies.kill(listenerPid, "SIGTERM");
  } catch (error) {
    if (isProcessMissingError(error)) {
      return false;
    }
    throw new Error(
      `Could not stop unhealthy OpenCode server on port ${port}: ${describeError(error)}`,
    );
  }

  if ((await readManagedServerPid(dependencies)) === String(listenerPid))
    await cleanupPidFile(dependencies);
  return true;
}

async function cleanupPidFile(dependencies: ServerDependencies): Promise<void> {
  const pidFile = join(dependencies.getDiffOwlDir(), "server.pid");
  if (!dependencies.existsSync(pidFile)) {
    return;
  }

  try {
    await dependencies.unlink(pidFile);
  } catch {}
}

async function findOpencodeListenerPid(
  port: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
  expectedPid?: number,
): Promise<number | null> {
  const pids = await findListenerPids(port, dependencies, signal);
  if (expectedPid !== undefined && pids.length && !pids.includes(expectedPid)) {
    throw new Error(
      `The listener on port ${port} changed during the OpenCode health check. Retry the operation.`,
    );
  }
  for (const pid of pids) {
    if (expectedPid !== undefined && pid !== expectedPid) continue;
    if (await isOpencodeProcess(pid, dependencies, signal)) return pid;
  }
  return null;
}

async function isPortListening(
  port: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<boolean> {
  const pids = await findListenerPids(port, dependencies, signal);
  signal?.throwIfAborted();
  return pids.length > 0;
}

async function findListenerPids(
  port: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<number[]> {
  if (process.platform === "win32") {
    return findListenerPidsWindows(port, dependencies, signal);
  }

  try {
    const stdout = await inspectCommand(
      "lsof",
      ["-nP", "-tiTCP:" + String(port), "-sTCP:LISTEN"],
      dependencies,
      signal,
    );
    return parsePids(stdout);
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}

async function findListenerPidsWindows(
  port: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<number[]> {
  try {
    const stdout = await inspectCommand("netstat", ["-ano"], dependencies, signal);
    const lines = stdout.split(/\r?\n/);
    const pids = new Set<number>();

    for (const line of lines) {
      // Columns: Proto, Local Address, Foreign Address, State, PID. Only the local endpoint's
      // complete port may match, so 4096 never selects 40960 or a foreign endpoint on 4096.
      const parts = line.trim().split(/\s+/);
      // `netstat -p tcpv6` labels IPv6 rows TCPv6; plain `-ano` rows are TCP with `[::]` endpoints.
      if (parts.length < 5 || !/^TCP(v6)?$/i.test(parts[0] ?? "")) {
        continue;
      }
      const localEndpoint = parts[1] ?? "";
      const localPort = localEndpoint.slice(localEndpoint.lastIndexOf(":") + 1);
      if (parts[3]?.toUpperCase() !== "LISTENING" || localPort !== String(port)) {
        continue;
      }

      const pid = parseInt(parts[4] ?? "", 10);
      if (!Number.isInteger(pid) || pid <= 0) {
        continue;
      }

      pids.add(pid);
    }
    return [...pids];
  } catch {
    signal?.throwIfAborted();
  }

  return [];
}

function parsePids(stdout: string): number[] {
  return stdout
    .trim()
    .split(/\s+/)
    .map((value) => parseInt(value, 10))
    .filter((value) => Number.isInteger(value) && value > 0);
}

async function waitUntilPortFree(
  port: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + PORT_RELEASE_WAIT_MS;
  while (Date.now() < deadline) {
    if (!(await isPortListening(port, dependencies, signal))) return;
    await sleep(PORT_RELEASE_POLL_MS, signal);
  }

  if (await isPortListening(port, dependencies, signal)) {
    throw new Error(
      `OpenCode server on port ${port} did not stop within ${PORT_RELEASE_WAIT_MS}ms. Retry: diffowl server stop && diffowl server start`,
    );
  }
}

async function isOpencodeProcess(
  pid: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<boolean> {
  const inspections: [string, string[]][] =
    process.platform === "win32"
      ? [
          [
            "powershell",
            [
              "-NoProfile",
              "-Command",
              `Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object -ExpandProperty CommandLine`,
            ],
          ],
          ["wmic", ["process", "where", `ProcessId=${pid}`, "get", "CommandLine"]],
          ["tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]],
        ]
      : [["ps", ["-p", String(pid), "-o", "command="]]];

  for (const [command, args] of inspections) {
    try {
      const stdout = await inspectCommand(command, args, dependencies, signal);
      if (stdout.toLowerCase().includes("opencode")) return true;
    } catch {
      signal?.throwIfAborted();
    }
  }
  return false;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function describeError<Failure>(error: Failure): string {
  const parsedError = z.instanceof(Error).safeParse(error);
  if (parsedError.success) return parsedError.data.message;

  return String(error);
}

function isProcessMissingError<Failure>(error: Failure): boolean {
  const parsedError = ProcessErrorSchema.safeParse(error);
  if (!parsedError.success) return false;

  return z.literal("ESRCH").safeParse(parsedError.data.code).success;
}
