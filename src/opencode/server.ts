import { execa } from "execa";
import { existsSync } from "node:fs";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ensureDiffOwlDir, getDiffOwlDir } from "../config.js";
import { type ChildEnvironment, childEnvironment } from "../git/environment.js";
import { BoundaryValueSchema, type BoundaryValue } from "./wire.js";
import { windowsOpenCode, windowsSystemTool } from "./windows-tools.js";

const HEALTH_TIMEOUT_MS = 2000;
const STARTUP_WAIT_MS = 3000;
const MAX_RETRIES = 10;
const PORT_RELEASE_WAIT_MS = 5000;
const PORT_RELEASE_POLL_MS = 200;

const versionPattern = /\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?/;
const ServerHealthResponseSchema = z.object({
  healthy: z.boolean(),
  version: z.string().optional(),
});
const ProcessErrorSchema = z.object({ code: BoundaryValueSchema.optional() });

export interface ServerDependencies {
  fetch: (input: string, init?: { signal: AbortSignal }) => Promise<ServerResponse>;
  execa: (command: string, args?: string[], options?: ServerCommandOptions) => ServerCommandResult;
  existsSync: (path: string) => boolean;
  windowsOpenCode: () => string;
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
};

const defaultDependencies: ServerDependencies = {
  fetch: async (input, init) => {
    const response = await fetch(input, { ...init, redirect: "manual" });
    return {
      ok: response.ok,
      status: response.status,
      json: async () => BoundaryValueSchema.parse(await response.json()),
    };
  },
  execa: (command, args, options) =>
    execa(process.platform === "win32" ? windowsSystemTool(command) : command, args, options),
  windowsOpenCode,
  existsSync: (path) => existsSync(path),
  readFile: (path, encoding) => readFile(path, encoding),
  writeFile: (path, data, encoding) => writeFile(path, data, encoding),
  unlink: (path) => unlink(path),
  ensureDiffOwlDir: () => ensureDiffOwlDir(),
  getDiffOwlDir: () => getDiffOwlDir(),
  kill: (pid, signal) => process.kill(pid, signal),
};

export type ServerHealth = {
  healthy: boolean;
  version?: string;
  authenticationRequired?: boolean;
};

const denied = { healthy: false, authenticationRequired: true };

export function serverAccessMessage(port: number): string {
  return `Could not verify or access the OpenCode server on port ${port}. Check its version and access settings, or configure a different DiffOwl server port.`;
}

/**
 * Fetch OpenCode server health, including the running server version when reported.
 */
export async function getServerHealth(
  port: number,
  dependencies: ServerDependencies = defaultDependencies,
  signal?: AbortSignal,
): Promise<ServerHealth | null> {
  signal?.throwIfAborted();
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let receivedResponse = false;
  try {
    const response = await dependencies.fetch(`http://127.0.0.1:${port}/global/health`, {
      signal: requestSignal,
    });
    receivedResponse = true;
    if (!response.ok) {
      return response.status !== undefined && response.status >= 300 && response.status < 500
        ? denied
        : null;
    }
    const parsed = ServerHealthResponseSchema.safeParse(await response.json());
    signal?.throwIfAborted();
    if (!parsed.success) return denied;
    const { healthy, version } = parsed.data;
    if (
      version !== undefined &&
      (!version.startsWith("1.") || version.match(versionPattern)?.[0] !== version)
    )
      return denied;
    return version === undefined ? { healthy } : { healthy, version };
  } catch {
    signal?.throwIfAborted();
    return receivedResponse ? denied : null;
  } finally {
    clearTimeout(timeout);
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
    return (await inspectInstallation(dependencies, signal)).version;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function inspectInstallation(dependencies: ServerDependencies, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const command = process.platform === "win32" ? dependencies.windowsOpenCode() : "opencode";
  const stdout = await inspectCommand(command, ["--version"], dependencies, signal);
  const version = stdout.match(versionPattern)?.[0] ?? null;
  return { command, version };
}

async function inspectCommand(
  command: string,
  args: string[],
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  try {
    const { stdout } = await dependencies.execa(command, args, {
      timeout: 5000,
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

/**
 * Check if an OpenCode server is running on the given port
 */
export async function isServerRunning(
  port: number,
  dependencies: ServerDependencies = defaultDependencies,
  signal?: AbortSignal,
): Promise<boolean> {
  const health = await getServerHealth(port, dependencies, signal);
  if (health?.authenticationRequired) throw new Error(serverAccessMessage(port));
  return health?.healthy === true;
}

/**
 * Ensure an OpenCode server is running. Connects to existing or spawns new.
 * Restarts a stale listener when its reported version differs from the CLI.
 * Returns the base URL.
 */
export async function ensureServer(
  port: number,
  dependencies: ServerDependencies = defaultDependencies,
  signal?: AbortSignal,
): Promise<string> {
  const baseUrl = `http://127.0.0.1:${port}`;

  signal?.throwIfAborted();
  const health = await getServerHealth(port, dependencies, signal);
  signal?.throwIfAborted();
  if (health?.authenticationRequired) throw new Error(serverAccessMessage(port));
  if (health?.healthy) {
    const cliVersion = await getInstalledOpencodeVersion(dependencies, signal);
    signal?.throwIfAborted();
    if (cliVersion && !cliVersion.startsWith("1.")) {
      throw new Error(`Unsupported OpenCode version ${cliVersion}. Use OpenCode 1.`);
    }
    if (health.version && cliVersion && health.version !== cliVersion) {
      if (!(await stopServer(port, dependencies, signal))) {
        throw new Error(`Could not locate or stop stale OpenCode server on port ${port}.`);
      }
    } else {
      return baseUrl;
    }
  }

  signal?.throwIfAborted();
  const stoppedUnhealthyListener = await stopUnhealthyServerListener(port, dependencies, signal);
  if (stoppedUnhealthyListener) {
    await waitUntilPortFree(port, dependencies, signal);
  } else if (await isPortListening(port, dependencies, signal)) {
    throw new Error(
      `Port ${port} is already in use by a non-OpenCode process. Stop that process or configure a different DiffOwl server port.`,
    );
  }

  signal?.throwIfAborted();
  await spawnServer(port, dependencies, signal);

  for (let i = 0; i < MAX_RETRIES; i++) {
    await sleep(STARTUP_WAIT_MS / MAX_RETRIES, signal);
    if (await isServerRunning(port, dependencies, signal)) return baseUrl;
    signal?.throwIfAborted();
  }

  await sleep(STARTUP_WAIT_MS, signal);
  if (await isServerRunning(port, dependencies, signal)) return baseUrl;
  signal?.throwIfAborted();

  throw new Error(
    `Failed to start OpenCode server on port ${port}. Is opencode installed? (npm i -g opencode-ai)`,
  );
}

/**
 * Spawn opencode serve as a detached background process.
 */
async function spawnServer(
  port: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<void> {
  const dir = await dependencies.ensureDiffOwlDir();
  const pidFile = join(dir, "server.pid");

  const { command, version } = await inspectInstallation(dependencies, signal);
  if (!version)
    throw new Error("Could not determine the installed OpenCode version. Use OpenCode 1.");
  if (!version.startsWith("1.")) {
    throw new Error(`Unsupported OpenCode version ${version}. Use OpenCode 1.`);
  }
  signal?.throwIfAborted();
  const subprocess = dependencies.execa(command, ["serve", "--port", String(port)], {
    detached: true,
    stdio: "ignore",
    cleanup: false,
    // The server outlives this review and serves later ones in other directories.
    ...childEnvironment("none"),
  });
  // Detached startup failures are reported by ensureServer's health check.
  void subprocess.catch(() => {});
  if (subprocess.pid) await dependencies.writeFile(pidFile, String(subprocess.pid), "utf-8");
  subprocess.unref?.();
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
 * Tries the managed PID file first, then any opencode serve listener on the port.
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

async function stopUnhealthyServerListener(
  port: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<boolean> {
  const listenerPid = await findOpencodeListenerPid(port, dependencies, signal);
  signal?.throwIfAborted();
  if (listenerPid === null) {
    return false;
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
): Promise<number | null> {
  const pids = await findListenerPids(port, dependencies, signal);
  for (const pid of pids) {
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
