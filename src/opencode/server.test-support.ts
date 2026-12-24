import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteDatabase, type SqliteDatabase } from "../state/sqlite.js";
import { readServerPid } from "./server-pid.js";
import { afterEach, beforeEach, vi } from "vitest";
import * as connection from "./connection.js";
import type { ServerDependencies } from "./server.js";

export const installed = process.platform === "win32" ? "C:\\bin\\opencode.exe" : "opencode";

export function netstatLine(port: number, pid: number): string {
  return `  TCP    0.0.0.0:${port}           0.0.0.0:0              LISTENING       ${pid}\r\n`;
}

/** The IPv4 table the identity check reads: one loopback listener and its accepted connection. */
export function netstatConnection(port: number, clientPort: number | undefined, pid: number) {
  const listener = `  TCP    127.0.0.1:${port}         0.0.0.0:0              LISTENING       ${pid}\r\n`;
  if (!clientPort) return listener;
  return `${listener}  TCP    127.0.0.1:${port}         127.0.0.1:${clientPort}        ESTABLISHED     ${pid}\r\n`;
}

// The detached execa child is both a Promise and a process handle.
export function fakeServeChild(
  pid: number,
  outcome: Promise<{ stdout: string | undefined }> = Promise.resolve({ stdout: undefined }),
) {
  return Object.assign(outcome, { pid, unref: vi.fn<() => void>(), kill: vi.fn(() => true) });
}

export function v1Health(version: string) {
  return { ok: true, json: async () => ({ healthy: true, version }) };
}

export function useServerFixture() {
  const createVerifiedTransport = connection.createVerifiedTransport;
  const mocks = {
    execa: vi.fn<ServerDependencies["execa"]>(),
    fetch: vi.fn<ServerDependencies["fetch"]>(),
    kill: vi.fn<ServerDependencies["kill"]>(),
  };

  let directory: string;
  let holder: SqliteDatabase | undefined;
  const pidFile = {
    read: () => readServerPid(directory),
    write: (pid: string) => writeFileSync(join(directory, "server.pid"), pid),
    async lock() {
      holder = await openSqliteDatabase(join(directory, "server.lock"));
      holder.exec("BEGIN IMMEDIATE");
    },
    unlock() {
      if (holder?.open) holder.close();
    },
  };
  const dependencies: ServerDependencies = {
    ensureDiffOwlDir: async () => directory,
    ensureOpenCodeDirectory: async () => directory,
    getDiffOwlDir: () => directory,
    ...mocks,
    realpath: async (path) => path,
    access: async () => {
      throw new Error("not found");
    },
    windowsOpenCode: async () => installed,
    // These tests fake the one-shot check that runs without the helper.
    windowsProcessImage: async () => null,
  };

  // Stubbed HTTP requests still exercise the socket-identity check. Real HTTP,
  // reconnection and event stream coverage live in connection.test.ts.
  function withListener(windowsImage = "C:\\bin\\opencode.exe"): ServerDependencies {
    const checks = new WeakMap<typeof fetch, (clientPort: number) => Promise<boolean>>();
    vi.spyOn(connection, "createVerifiedTransport").mockImplementation((port, check) => {
      const transport = createVerifiedTransport(port, check);
      checks.set(transport.fetch, check);
      return transport;
    });
    return {
      ...dependencies,
      fetch: async (url, init) => {
        const check = checks.get(init.transport);
        if (!check || !(await check(55555))) throw new Error("fixture connection rejected");
        return mocks.fetch(url, init);
      },
      execa: (command, args, options) => {
        const reply = (stdout: string) => Promise.resolve({ stdout });
        const pid = pidFile.read() ?? "11111";
        if (command === "netstat" && args?.includes("-p"))
          return reply(netstatConnection(4096, 55555, Number(pid)));
        if (command === "powershell" && args?.some((arg) => arg.includes("GetOwnerSid")))
          return reply(windowsImage);
        if (command === "which" || command === "readlink") return reply("/bin/opencode");
        if (command === "lsof" && args?.includes("-d")) return reply("ftxt\nn/bin/opencode");
        if (command === "lsof" && args?.includes("-Fpun")) {
          const peer = args.includes("-sTCP:ESTABLISHED") ? "->127.0.0.1:55555" : "";
          return reply(`p${pid}\nu${process.geteuid?.()}\nn127.0.0.1:4096${peer}`);
        }
        return mocks.execa(command, args, options);
      },
    };
  }

  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    directory = mkdtempSync(join(tmpdir(), "diffowl-server-"));
    mocks.kill.mockReturnValue(true);
  });

  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
    pidFile.unlock();
    rmSync(directory, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  return { mocks, dependencies, withListener, pidFile };
}
