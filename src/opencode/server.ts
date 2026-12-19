import { execa } from "execa";
import { access, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ensureDiffOwlDir, getDiffOwlDir } from "../config.js";
import { type ChildEnvironment, childEnvironment } from "../git/environment.js";
import { BoundaryValueSchema, type BoundaryValue } from "./wire.js";
import { windowsOpenCode, windowsSystemTool } from "./windows-tools.js";
import {
  DeletedListenerImageError,
  inspectCommand,
  installedVersion,
  listenerProcessId,
  listenerTimeoutMs,
  resolveServerCommand,
  supportedMajor,
  versionPattern,
} from "./inspection.js";
import {
  type PidRecord,
  readServerPid,
  removeServerPid,
  withLock,
  withPidLock,
} from "./server-pid.js";
import type { VerifiedTransport } from "./connection.js";
import { createV2ServerEnvironment, ensureOpenCodeDirectory, v2Headers } from "./v2-server.js";

const STARTUP_WAIT_MS = 3000;
const MAX_RETRIES = 10;
// OpenCode 2 can take over 40 seconds to release its listener after an interrupted review.
const PORT_RELEASE_WAIT_MS = 60_000;
const PORT_RELEASE_POLL_MS = 200;

const ServerHealthResponseSchema = z.object({
  healthy: z.boolean(),
  version: z.string().optional(),
});
const ProcessErrorSchema = z.object({ code: BoundaryValueSchema.optional() });

export interface ServerDependencies {
  fetch: (
    input: string,
    init: { signal: AbortSignal; headers?: Record<string, string>; transport: typeof fetch },
  ) => Promise<ServerResponse>;
  execa: (command: string, args?: string[], options?: ServerCommandOptions) => ServerCommandResult;
  windowsOpenCode: (signal?: AbortSignal) => Promise<string>;
  access: (path: string) => Promise<void>;
  realpath: (path: string) => Promise<string>;
  ensureDiffOwlDir: () => Promise<string>;
  ensureOpenCodeDirectory: () => Promise<string>;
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

export const defaultServerDependencies: ServerDependencies = {
  fetch: async (input, { transport, ...request }) => {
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
  realpath,
  ensureDiffOwlDir: () => ensureDiffOwlDir(),
  ensureOpenCodeDirectory,
  getDiffOwlDir: () => getDiffOwlDir(),
  kill: (pid, signal) => process.kill(pid, signal),
};

export type V2Server = {
  healthy: true;
  protocol: "v2";
  port: number;
  version: string;
  listenerPid: number;
  authenticated: boolean;
  transport: VerifiedTransport;
};

export type RunningServer =
  | V2Server
  | {
      healthy: true;
      protocol: "v1";
      version?: string;
      listenerPid?: number;
      transport: VerifiedTransport;
    };

type ServerHealth =
  | RunningServer
  | { healthy: false; version?: string; listenerPid?: number; authenticationRequired?: true };

const v2Info = z.object({ version: z.string().regex(/^2\./), pid: z.number().int().positive() });
const v2Challenge = z.object({ _tag: z.literal("UnauthorizedError"), message: z.string() });
const denied = { healthy: false, authenticationRequired: true } as const;

type ListenerProbe = {
  pid?: number;
  inspecting?: boolean;
  signal: AbortSignal | undefined;
};

/** The legacy health route can identify v1, but cannot authorize a v2 connection. */
export async function getServerHealth(
  port: number,
  dependencies: ServerDependencies = defaultServerDependencies,
  signal?: AbortSignal,
): Promise<ServerHealth | null> {
  signal?.throwIfAborted();
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  let preserveListener = false;
  const probe: ListenerProbe = { signal };
  const unavailable = (): ServerHealth | null => {
    if (preserveListener) return denied;
    return probe.pid ? { healthy: false, listenerPid: probe.pid } : null;
  };
  try {
    // Pin the first request so a same-version replacement cannot inherit the review.
    const transport = await listenerTransport(port, "owner", dependencies, probe);
    const fetchHealth = (
      path: string,
      connection: VerifiedTransport,
      headers?: Record<string, string>,
    ) => {
      const timeout = AbortSignal.timeout(listenerTimeoutMs(probe.pid));
      return dependencies.fetch(`http://127.0.0.1:${port}${path}`, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        transport: connection.fetch,
        ...(headers && { headers }),
      });
    };
    const res = await fetchHealth("/global/health", transport);
    preserveListener =
      res.ok || (res.status !== undefined && res.status >= 300 && res.status < 500);
    if (res.ok) {
      const legacy = ServerHealthResponseSchema.safeParse(await res.json().catch(() => null));
      if (legacy.success) {
        const { healthy, version } = legacy.data;
        if (version !== undefined && version.match(versionPattern)?.[0] !== version) return denied;
        if (version === undefined || version.startsWith("1.")) {
          probe.signal = undefined;
          const identity = {
            ...(version !== undefined && { version }),
            ...(probe.pid && { listenerPid: probe.pid }),
          };
          return healthy
            ? { healthy, protocol: "v1", transport, ...identity }
            : { healthy, ...identity };
        }
        if (!version.startsWith("2.")) return denied;
      }
    }

    signal?.throwIfAborted();
    const response = await fetchHealth("/api/info", transport);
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
    if (!pid) return denied;
    probe.pid = pid;
    const verified = await listenerTransport(port, "installed", dependencies, probe);
    if (challenge) {
      const headers = await v2Headers(port);
      if (!headers["authorization"]) return denied;
      const authenticated = await fetchHealth("/api/info", verified, headers);
      if (!authenticated.ok) return denied;
      info = v2Info.safeParse(await authenticated.json());
    }
    if (!info.success || info.data.pid !== pid) return denied;
    // Cleanup reuses this transport and may reconnect after the review was cancelled.
    probe.signal = undefined;
    return {
      healthy: true,
      version: info.data.version,
      protocol: "v2",
      port,
      listenerPid: pid,
      authenticated: challenge,
      transport: verified,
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
    if (!pid) return false;
    probe.pid = pid;
    probe.inspecting = false;
    return true;
  });
}

/**
 * Read the installed OpenCode CLI version from PATH.
 */
export async function getInstalledOpencodeVersion(
  dependencies: ServerDependencies = defaultServerDependencies,
  signal?: AbortSignal,
): Promise<string | null> {
  return installedVersion(dependencies, signal);
}

/** Keep the verified transport with the listener that passed the health check. */
export async function getRunningServer(
  port: number,
  dependencies: ServerDependencies = defaultServerDependencies,
  signal?: AbortSignal,
): Promise<RunningServer | null> {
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
  if (health && !health.healthy && health.authenticationRequired) {
    throw new Error(
      `Could not verify or authenticate the OpenCode server on port ${port}. Check the listener and set OPENCODE_PASSWORD for that server.`,
    );
  }
  return health;
}

async function withServerLock<T>(
  port: number,
  dependencies: ServerDependencies,
  run: () => Promise<T>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const shared = await dependencies.ensureOpenCodeDirectory();
  return withLock(join(shared, `${port}.lock`), run, signal);
}

/**
 * Ensure an OpenCode server is running. Connects to existing or spawns new.
 * Restarts a stale listener when its reported version differs from the CLI.
 */
export async function ensureServer(
  port: number,
  dependencies: ServerDependencies = defaultServerDependencies,
  signal?: AbortSignal,
): Promise<RunningServer & { stopStarted?: () => Promise<void> }> {
  return withServerLock(
    port,
    dependencies,
    async () => {
      // Probe after the previous launch finishes. A starting server can report unhealthy.
      const health = await checkServerAccess(port, dependencies, signal);
      if (health?.healthy) {
        const installed = await getInstalledOpencodeVersion(dependencies, signal);
        signal?.throwIfAborted();
        if (installed) supportedMajor(installed);
        if (!health.version || !installed || health.version === installed) return health;
      }
      const directory = await dependencies.ensureDiffOwlDir();
      return withPidLock(
        directory,
        (record) => startServer(port, health, dependencies, record, signal),
        signal,
      );
    },
    signal,
  );
}

async function startServer(
  port: number,
  health: ServerHealth | null,
  dependencies: ServerDependencies,
  record: PidRecord,
  signal?: AbortSignal,
) {
  record.prepare();
  signal?.throwIfAborted();
  const expectedPid = health?.listenerPid;
  if (
    expectedPid !== undefined &&
    (await stopListenerForRestart(port, expectedPid, dependencies, signal))
  ) {
    await waitUntilPortFree(port, dependencies, signal);
    record.remove(String(expectedPid));
  } else if (health?.healthy) {
    throw new Error(`Could not locate or stop stale OpenCode server on port ${port}.`);
  } else if (await isPortListening(port, dependencies, signal)) {
    throw new Error(
      `Port ${port} is already in use by a non-OpenCode process. Stop that process or configure a different DiffOwl server port.`,
    );
  }

  const { command, major } = await resolveServerCommand(dependencies, signal);
  signal?.throwIfAborted();
  const environment = major === 2 ? await createV2ServerEnvironment(port) : {};
  signal?.throwIfAborted();
  const child = dependencies.execa(command, ["serve", "--port", String(port)], {
    detached: true,
    stdio: "ignore",
    cleanup: false,
    // The server outlives this review and serves later ones in other directories.
    ...childEnvironment("none", environment),
  });
  void child.catch(() => {});
  try {
    if (child.pid) record.publish(child.pid);
    child.unref?.();
    for (let i = 0; i <= MAX_RETRIES; i++) {
      await sleep(i === MAX_RETRIES ? STARTUP_WAIT_MS : STARTUP_WAIT_MS / MAX_RETRIES, signal);
      const running = await getRunningServer(port, dependencies, signal);
      if (!running) continue;
      if (running.listenerPid !== child.pid)
        throw new Error(
          `A different process started listening on port ${port}. Retry the operation.`,
        );
      return {
        ...running,
        stopStarted: async () => {
          await withServerLock(port, dependencies, async () => {
            await stopChild(child);
            if (child.pid) await removeServerPid(dependencies.getDiffOwlDir(), String(child.pid));
          });
        },
      };
    }
    throw new Error(
      `Failed to start OpenCode server on port ${port}. Is opencode installed? (npm i -g opencode-ai)`,
    );
  } catch (error) {
    // A cancelled caller can already be sharing the listener with another checkout.
    signal?.throwIfAborted();
    try {
      await stopChild(child);
      if (child.pid) record.remove(String(child.pid));
    } catch {
      // Keep the PID for a retry and report the original startup failure.
    }
    throw error;
  }
}

// Execa settles on exit, including rejection when terminated by a signal.
async function stopChild(child: ServerCommandResult) {
  child.kill?.("SIGTERM");
  const timer = new AbortController();
  try {
    await Promise.race([
      child.catch(() => {}),
      sleep(PORT_RELEASE_WAIT_MS, timer.signal).then(() => {
        throw new Error(
          `OpenCode process ${child.pid} did not exit. Retry with diffowl server stop.`,
        );
      }),
    ]);
  } finally {
    timer.abort();
  }
}

/**
 * Stop the OpenCode server on the configured port.
 * Only an explicit stop can fall back to the managed PID file.
 */
export async function stopServer(
  port: number,
  dependencies: ServerDependencies = defaultServerDependencies,
  signal?: AbortSignal,
): Promise<boolean> {
  return withServerLock(
    port,
    dependencies,
    () => stopLockedServer(port, dependencies, signal),
    signal,
  );
}

async function stopLockedServer(
  port: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
) {
  const recorded = readServerPid(dependencies.getDiffOwlDir());
  let stopped: string | undefined;
  if (recorded !== null) {
    const pid = Number(recorded);
    const result =
      Number.isSafeInteger(pid) && pid > 0
        ? await stopOpenCodeProcess(pid, dependencies, signal, port)
        : "stale";
    if (result === "stopped") stopped = recorded;
    if (result === "stale") await removeServerPid(dependencies.getDiffOwlDir(), recorded);
  }
  if (stopped === undefined) {
    for (const pid of await findListenerPids(port, dependencies, signal)) {
      if ((await stopOpenCodeProcess(pid, dependencies, signal)) === "stopped") {
        stopped = String(pid);
        break;
      }
    }
  }
  signal?.throwIfAborted();
  if (stopped === undefined) return false;
  await waitUntilPortFree(port, dependencies, signal);
  await removeServerPid(dependencies.getDiffOwlDir(), stopped);
  return true;
}

async function stopListenerForRestart(
  port: number,
  expectedPid: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
): Promise<boolean> {
  const pids = await findListenerPids(port, dependencies, signal);
  signal?.throwIfAborted();
  if (!pids.length) return false;
  if (!pids.includes(expectedPid)) {
    throw new Error(
      `The listener on port ${port} changed during the OpenCode health check. Retry the operation.`,
    );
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
    dependencies.kill(expectedPid, "SIGTERM");
  } catch (error) {
    if (isProcessMissingError(error)) {
      return false;
    }
    throw new Error(
      `Could not stop unhealthy OpenCode server on port ${port}: ${describeError(error)}`,
    );
  }

  return true;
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
  const windows = process.platform === "win32";
  const tool = windows ? "netstat" : "lsof";
  const args = windows ? ["-ano"] : ["-nP", "-tiTCP:" + String(port), "-sTCP:LISTEN"];
  try {
    const stdout = await inspectCommand(tool, args, dependencies, signal);
    return windows ? parseWindowsListeners(stdout, port) : parsePids(stdout);
  } catch (cause) {
    signal?.throwIfAborted();
    // lsof reports an empty selection with exit 1 and no diagnostic.
    if (
      !windows &&
      cause instanceof Error &&
      "exitCode" in cause &&
      cause.exitCode === 1 &&
      !("stderr" in cause && cause.stderr)
    )
      return [];
    throw new Error(
      `Could not check port ${port} with ${tool}. Check that it is installed and retry.`,
      { cause },
    );
  }
}

function parseWindowsListeners(stdout: string, port: number): number[] {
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

async function stopOpenCodeProcess(
  pid: number,
  dependencies: ServerDependencies,
  signal?: AbortSignal,
  managedPort?: number,
): Promise<"stopped" | "stale" | "unrelated"> {
  try {
    const command =
      process.platform === "win32"
        ? await inspectCommand(
            "powershell",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              `Get-CimInstance Win32_Process -ErrorAction Stop -Filter 'ProcessId = ${pid}' | Select-Object -ExpandProperty CommandLine`,
            ],
            dependencies,
            signal,
          )
        : await inspectCommand("ps", ["-p", String(pid), "-o", "command="], dependencies, signal);
    const line = command.trim();
    if (!line) throw new Error("No command line returned.");
    // Only the exact invocation we launch can identify a child before it listens.
    const serve =
      /^(?:"(?:[^"]*[\\/])?opencode(?:\.exe)?"|(?:\S*[\\/])?opencode(?:\.exe)?)\s+(serve(?:\s.*)?)$/i;
    const args = serve.exec(line)?.[1];
    if (managedPort !== undefined) {
      if (!args) return "stale";
      if (args !== `serve --port ${managedPort}`) return "unrelated";
    } else if (!args) {
      // Unix ps prints paths with spaces unquoted. Check the listener's
      // executable separately instead of treating arguments as part of the path.
      if (
        process.platform === "win32" ||
        !line.startsWith("/") ||
        !/\/opencode serve(?:\s|$)/.test(line)
      )
        return "stale";
      const image = await inspectCommand(
        "ps",
        ["-p", String(pid), "-o", "comm="],
        dependencies,
        signal,
      );
      if (!/^(?:.*\/)?opencode$/.test(image.trim())) return "stale";
    }
  } catch (cause) {
    signal?.throwIfAborted();
    // Inspection can fail because the process has already exited.
    try {
      dependencies.kill(pid, 0);
    } catch (error) {
      if (isProcessMissingError(error)) return "stale";
    }
    throw new Error(
      `Could not inspect process ${pid}. Check access and retry \`diffowl server stop\`.`,
      { cause },
    );
  }
  signal?.throwIfAborted();
  try {
    dependencies.kill(pid, "SIGTERM");
    return "stopped";
  } catch (error) {
    if (isProcessMissingError(error)) return "stale";
    throw error;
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
