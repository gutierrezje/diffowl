import { execa } from "execa";
import { existsSync } from "node:fs";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ensureDiffOwlDir, getDiffOwlDir } from "../config.js";
import { type ChildEnvironment, childEnvironment } from "../git/environment.js";
import { BoundaryValueSchema, type BoundaryValue } from "./wire.js";
import { createV2ServerEnvironment, v2Headers } from "./v2-server.js";

const HEALTH_TIMEOUT_MS = 2000;
const STARTUP_WAIT_MS = 3000;
const MAX_RETRIES = 10;
const PORT_RELEASE_WAIT_MS = 5000;
const MANAGED_STOP_WAIT_MS = 15000;
const PORT_RELEASE_POLL_MS = 200;

const ServerHealthResponseSchema = z.object({
  healthy: z.boolean(),
  version: z.string().optional().catch(undefined),
});
const ProcessErrorSchema = z.object({ code: BoundaryValueSchema.optional() });

export interface ServerDependencies {
  fetch: (
    input: string,
    init?: { signal: AbortSignal; headers?: Record<string, string> },
  ) => Promise<ServerResponse>;
  execa: (command: string, args?: string[], options?: ServerCommandOptions) => ServerCommandResult;
  existsSync: (path: string) => boolean;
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
    const response = await fetch(input, init);
    return {
      ok: response.ok,
      status: response.status,
      json: async () => BoundaryValueSchema.parse(await response.json()),
    };
  },
  execa: (command, args, options) => execa(command, args, options),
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

/**
 * Fetch OpenCode server health, including the running server version when reported.
 */
export async function getServerHealth(
  port: number,
  dependencies: ServerDependencies = defaultDependencies,
  signal?: AbortSignal,
): Promise<ServerHealth | null> {
  try {
    const fetchHealth = (path: string, headers?: Record<string, string>) => {
      const timeout = AbortSignal.timeout(HEALTH_TIMEOUT_MS);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const url = `http://127.0.0.1:${port}${path}`;
      return headers === undefined
        ? dependencies.fetch(url, { signal: requestSignal })
        : dependencies.fetch(url, { signal: requestSignal, headers });
    };
    const res = await fetchHealth("/global/health");
    if (res.ok) {
      const parsedBody = ServerHealthResponseSchema.safeParse(await res.json().catch(() => null));
      if (parsedBody.success) {
        const health: ServerHealth = { healthy: parsedBody.data.healthy };
        if (parsedBody.data.version !== undefined) health.version = parsedBody.data.version;
        return health;
      }
    }

    // V2 serves the web app at the old health route. Its authenticated info endpoint
    // identifies the actual server and avoids mistaking an HTML response for v1.
    let v2 = await fetchHealth("/api/info");
    const challenge =
      !v2.ok && v2.status === 401
        ? z
            .object({ _tag: z.literal("UnauthorizedError"), message: z.string() })
            .safeParse(await v2.json().catch(() => null))
        : undefined;
    const publicInfo = v2.ok
      ? z
          .object({ version: z.string().regex(/^2\./), pid: z.number().positive() })
          .safeParse(await v2.json().catch(() => null))
      : undefined;
    if (!challenge?.success && !publicInfo?.success) return null;
    // A JSON challenge is not proof of the listener's identity. Check the local
    // process before sending any configured or generated password.
    if (!(await isV2ServeListener(port, dependencies))) {
      return { healthy: false, authenticationRequired: true };
    }
    if (publicInfo?.success) return { healthy: true, version: publicInfo.data.version };
    const headers = await v2Headers(port);
    if (Object.keys(headers).length === 0) return { healthy: false, authenticationRequired: true };
    v2 = await fetchHealth("/api/info", headers);
    if (!v2.ok) {
      // An authenticated v2 endpoint returns a JSON error, while a web fallback is HTML.
      return v2.status === 401 || v2.status === 403
        ? { healthy: false, authenticationRequired: true }
        : null;
    }
    const info = z
      .object({ version: z.string().regex(/^2\./), pid: z.number().positive() })
      .safeParse(await v2.json().catch(() => null));
    return info.success ? { healthy: true, version: info.data.version } : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function isV2ServeListener(port: number, dependencies: ServerDependencies): Promise<boolean> {
  const pids = await findListenerPids(port, dependencies);
  for (const pid of pids) {
    try {
      const result =
        process.platform === "win32"
          ? await dependencies.execa(
              "powershell",
              [
                "-NoProfile",
                "-Command",
                `Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object -ExpandProperty CommandLine`,
              ],
              { timeout: 5000 },
            )
          : await dependencies.execa("ps", ["-p", String(pid), "-o", "command="], {
              timeout: 5000,
            });
      // Require the executable and subcommand as adjacent arguments.
      if (
        /(?:^|\s|["'])[^\s"']*[/\\]opencode(?:\.exe)?["']?\s+serve(?:\s|$)|(?:^|\s)opencode(?:\.exe)?\s+serve(?:\s|$)/i.test(
          result.stdout ?? "",
        )
      ) {
        return true;
      }
    } catch {}
  }
  return false;
}

/**
 * Read the installed OpenCode CLI version from PATH.
 */
export async function getInstalledOpencodeVersion(
  dependencies: ServerDependencies = defaultDependencies,
): Promise<string | null> {
  try {
    const { stdout } = await dependencies.execa("opencode", ["--version"], { timeout: 5000 });
    const trimmed = stdout?.trim() ?? "";
    if (!trimmed) {
      return null;
    }

    const match = trimmed.match(/(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/);
    return match?.[1] ?? null;
  } catch {
    return null;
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
  if (health?.authenticationRequired) {
    throw new Error(
      `Could not verify or authenticate the OpenCode server on port ${port}. Check the listener and set OPENCODE_PASSWORD for that server.`,
    );
  }
  if (health?.healthy) {
    const cliVersion = await getInstalledOpencodeVersion(dependencies);
    if (health.version && cliVersion && health.version !== cliVersion) {
      if (!(await stopServer(port, dependencies))) {
        throw new Error(`Could not locate or stop stale OpenCode server on port ${port}.`);
      }
    } else {
      return baseUrl;
    }
  }

  const stoppedUnhealthyListener = await stopUnhealthyServerListener(port, dependencies);
  if (stoppedUnhealthyListener) {
    await waitUntilPortFree(port, dependencies);
  } else if (await isPortListening(port, dependencies)) {
    throw new Error(
      `Port ${port} is already in use by a non-OpenCode process. Stop that process or configure a different DiffOwl server port.`,
    );
  }

  signal?.throwIfAborted();
  const spawned = await spawnServer(port, dependencies);

  try {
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
  } catch (error) {
    if (spawned.v2) await cleanupFailedV2Start(spawned.pid, dependencies);
    throw error;
  }
}

async function checkOpencodeInstalled(dependencies: ServerDependencies): Promise<void> {
  const isWin = process.platform === "win32";
  const checkCmd = isWin ? "where" : "which";
  try {
    await dependencies.execa(checkCmd, ["opencode"]);
  } catch {
    try {
      await dependencies.execa("opencode", ["--version"], { timeout: 5000 });
    } catch {
      throw new Error(
        "opencode not found. Install it: npm i -g opencode-ai\nSee: https://opencode.ai/docs/",
      );
    }
  }
}

/**
 * Spawn opencode serve as a detached background process
 */
async function spawnServer(
  port: number,
  dependencies: ServerDependencies,
): Promise<{ pid?: number; v2: boolean }> {
  const dir = await dependencies.ensureDiffOwlDir();
  const pidFile = join(dir, "server.pid");

  await checkOpencodeInstalled(dependencies);

  const version = await getInstalledOpencodeVersion(dependencies);
  if (!version)
    throw new Error("Could not determine the installed OpenCode version. Use OpenCode 1 or 2.");
  if (!/^[12]\./.test(version)) {
    throw new Error(`Unsupported OpenCode version ${version}. Use OpenCode 1 or 2.`);
  }
  const v2 = version.startsWith("2.");
  const environment = v2 ? await createV2ServerEnvironment(port) : {};
  let subprocess: ServerCommandResult | undefined;
  try {
    subprocess = dependencies.execa("opencode", ["serve", "--port", String(port)], {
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
    return subprocess.pid === undefined ? { v2 } : { pid: subprocess.pid, v2 };
  } catch (error) {
    if (v2) await cleanupFailedV2Start(subprocess?.pid, dependencies);
    throw error;
  }
}

async function cleanupFailedV2Start(pid: number | undefined, dependencies: ServerDependencies) {
  if (pid !== undefined && (await isOpencodeProcess(pid, dependencies))) {
    try {
      dependencies.kill(pid, "SIGTERM");
    } catch {}
  }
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
 * Tries the managed PID file first, then any opencode serve listener on the port.
 */
export async function stopServer(
  port: number,
  dependencies: ServerDependencies = defaultDependencies,
): Promise<boolean> {
  if (await stopManagedServer(dependencies)) {
    await waitUntilPortFree(port, dependencies, MANAGED_STOP_WAIT_MS);
    return true;
  }

  const listenerPid = await findOpencodeListenerPid(port, dependencies);
  if (listenerPid === null) {
    return false;
  }

  if (!(await isOpencodeProcess(listenerPid, dependencies))) {
    return false;
  }

  try {
    dependencies.kill(listenerPid, "SIGTERM");
  } catch {
    return false;
  }

  await cleanupPidFile(dependencies);
  await waitUntilPortFree(port, dependencies, MANAGED_STOP_WAIT_MS);
  return true;
}

async function stopManagedServer(dependencies: ServerDependencies): Promise<boolean> {
  const dir = dependencies.getDiffOwlDir();
  const pidFile = join(dir, "server.pid");

  if (!dependencies.existsSync(pidFile)) {
    return false;
  }

  let pid: number;
  try {
    pid = parseInt(await dependencies.readFile(pidFile, "utf-8"), 10);
  } catch {
    try {
      await dependencies.unlink(pidFile);
    } catch {}
    return false;
  }

  try {
    dependencies.kill(pid, 0);
  } catch {
    try {
      await dependencies.unlink(pidFile);
    } catch {}
    return false;
  }

  if (!(await isOpencodeProcess(pid, dependencies))) {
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
): Promise<boolean> {
  const listenerPid = await findOpencodeListenerPid(port, dependencies);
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
): Promise<number | null> {
  const pids = await findListenerPids(port, dependencies);

  for (const pid of pids) {
    if (await isOpencodeProcess(pid, dependencies)) {
      return pid;
    }
  }
  return null;
}

async function isPortListening(port: number, dependencies: ServerDependencies): Promise<boolean> {
  return (await findListenerPids(port, dependencies)).length > 0;
}

async function findListenerPids(port: number, dependencies: ServerDependencies): Promise<number[]> {
  if (process.platform === "win32") {
    return findListenerPidsWindows(port, dependencies);
  }

  try {
    const { stdout } = await dependencies.execa(
      "lsof",
      ["-nP", "-tiTCP:" + String(port), "-sTCP:LISTEN"],
      {
        timeout: 5000,
      },
    );
    return parsePids(stdout ?? "");
  } catch {
    return [];
  }
}

async function findListenerPidsWindows(
  port: number,
  dependencies: ServerDependencies,
): Promise<number[]> {
  try {
    const { stdout } = await dependencies.execa("netstat", ["-ano"], { timeout: 5000 });
    const lines = (stdout ?? "").split(/\r?\n/);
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
  } catch {}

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
  timeoutMs = PORT_RELEASE_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortListening(port, dependencies))) {
      return;
    }
    await sleep(PORT_RELEASE_POLL_MS);
  }

  if (await isPortListening(port, dependencies)) {
    throw new Error(
      `OpenCode server on port ${port} did not stop within ${timeoutMs}ms. Retry: diffowl server stop && diffowl server start`,
    );
  }
}

async function isOpencodeProcess(pid: number, dependencies: ServerDependencies): Promise<boolean> {
  const isWin = process.platform === "win32";

  try {
    if (isWin) {
      try {
        const { stdout } = await dependencies.execa("powershell", [
          "-NoProfile",
          "-Command",
          `Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object -ExpandProperty CommandLine`,
        ]);
        if ((stdout ?? "").toLowerCase().includes("opencode")) {
          return true;
        }
      } catch {}

      try {
        const { stdout } = await dependencies.execa("wmic", [
          "process",
          "where",
          `ProcessId=${pid}`,
          "get",
          "CommandLine",
        ]);
        if ((stdout ?? "").toLowerCase().includes("opencode")) {
          return true;
        }
      } catch {}

      const { stdout } = await dependencies.execa("tasklist", [
        "/FI",
        `PID eq ${pid}`,
        "/FO",
        "CSV",
        "/NH",
      ]);
      return (stdout ?? "").toLowerCase().includes("opencode");
    }

    const { stdout } = await dependencies.execa("ps", ["-p", String(pid), "-o", "command="]);
    return (stdout ?? "").toLowerCase().includes("opencode");
  } catch {
    return false;
  }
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
