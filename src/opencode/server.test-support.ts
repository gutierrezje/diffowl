import { afterEach, beforeEach, vi } from "vitest";
import * as connection from "./connection.js";
import type { ServerDependencies } from "./server.js";

export const installed = process.platform === "win32" ? "C:\\bin\\opencode.exe" : "opencode";

export function netstatLine(port: number, pid: number): string {
  return `  TCP    0.0.0.0:${port}           0.0.0.0:0              LISTENING       ${pid}\r\n`;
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
    writeFile: vi.fn<ServerDependencies["writeFile"]>(),
    readFile: vi.fn<ServerDependencies["readFile"]>(),
    unlink: vi.fn<ServerDependencies["unlink"]>(),
    existsSync: vi.fn<ServerDependencies["existsSync"]>(),
    ensureDiffOwlDir: vi.fn<ServerDependencies["ensureDiffOwlDir"]>(),
    getDiffOwlDir: vi.fn<ServerDependencies["getDiffOwlDir"]>(),
    kill: vi.fn<ServerDependencies["kill"]>(),
  };

  const dependencies: ServerDependencies = {
    ...mocks,
    realpath: async (path) => path,
    access: async () => {
      throw new Error("not found");
    },
    windowsOpenCode: async () => installed,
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
        const pid = mocks.writeFile.mock.calls.at(-1)?.[1] ?? "11111";
        if (command === "powershell" && args?.includes("-NonInteractive"))
          return reply(pid + "\r\n" + windowsImage);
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
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.ensureDiffOwlDir.mockResolvedValue("/tmp/diffowl");
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.readFile.mockResolvedValue("");
    mocks.unlink.mockResolvedValue(undefined);
    mocks.existsSync.mockReturnValue(false);
    mocks.kill.mockReturnValue(true);
  });

  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  return { mocks, dependencies, withListener };
}
