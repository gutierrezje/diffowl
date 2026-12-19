import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as connection from "./connection.js";
import {
  ensureServer,
  getServerHealth,
  getRunningServer,
  stopServer,
  type ServerDependencies,
} from "./server.js";
import { windowsOpenCode, windowsSystemTool } from "./windows-tools.js";
import { createV2Client } from "./v2-server.js";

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

const installed = process.platform === "win32" ? "C:\\bin\\opencode.exe" : "opencode";
const dependencies: ServerDependencies = {
  execa: mocks.execa,
  fetch: mocks.fetch,
  writeFile: mocks.writeFile,
  readFile: mocks.readFile,
  unlink: mocks.unlink,
  existsSync: mocks.existsSync,
  realpath: async (path) => path,
  access: async () => {
    throw new Error("not found");
  },
  windowsOpenCode: async () => installed,
  ensureDiffOwlDir: mocks.ensureDiffOwlDir,
  getDiffOwlDir: mocks.getDiffOwlDir,
  kill: mocks.kill,
};

// The lifecycle fixtures stub fetch, so drive the first socket check explicitly.
// Real HTTP, reconnection and event stream coverage live in connection.test.ts.
function withListener(windowsImage = "C:\\bin\\opencode.exe"): ServerDependencies {
  const create = connection.createVerifiedTransport;
  let verify: ((clientPort: number) => Promise<boolean>) | undefined;
  vi.spyOn(connection, "createVerifiedTransport").mockImplementationOnce((port, check) => {
    verify = check;
    return create(port, check);
  });
  return {
    ...dependencies,
    fetch: async (url, init) => {
      if (verify) {
        const check = verify;
        verify = undefined;
        if (!(await check(55555))) throw new Error("fixture connection rejected");
      }
      return mocks.fetch(url, init);
    },
    execa: (command, args, options) => {
      const reply = (stdout: string) => Promise.resolve({ stdout });
      if (command === "powershell" && args?.includes("-NonInteractive"))
        return reply("11111\r\n" + windowsImage);
      if (command === "which" || command === "readlink") return reply("/bin/opencode");
      if (command === "lsof" && args?.includes("-d")) return reply("ftxt\nn/bin/opencode");
      if (command === "lsof" && args?.includes("-Fpun")) {
        const peer = args.includes("-sTCP:ESTABLISHED") ? "->127.0.0.1:55555" : "";
        return reply(`p11111\nu${process.geteuid?.()}\nn127.0.0.1:4096${peer}`);
      }
      return mocks.execa(command, args, options);
    },
  };
}

/**
 * Build a netstat -ano line that `findOpencodeListenerPidWindows` will parse.
 */
function netstatLine(port: number, pid: number): string {
  return `  TCP    0.0.0.0:${port}           0.0.0.0:0              LISTENING       ${pid}\r\n`;
}

/**
 * Minimal stand-in for the detached execa child spawnServer creates: a real
 * promise (so its `.catch` wiring is exercised, not mocked away) carrying the
 * `pid` and `unref` members the production code touches.
 */
function fakeServeChild(
  pid: number,
  outcome: Promise<{ stdout: string | undefined }> = Promise.resolve({ stdout: undefined }),
) {
  return Object.assign(outcome, { pid, unref: vi.fn(), kill: vi.fn(() => true) });
}

describe("getServerHealth", () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.execa.mockReset();
    mocks.kill.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(globalThis, "fetch");
  });

  it("returns health and version from the server endpoint", async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ healthy: true, version: "1.17.7" }),
    });
    vi.stubGlobal("fetch", mocks.fetch);

    await expect(getServerHealth(4096, dependencies)).resolves.toEqual({
      healthy: true,
      version: "1.17.7",
    });
  });

  it.each([302, 401, 403, 404])(
    "does not replace a listener that returns HTTP %s",
    async (status) => {
      mocks.fetch.mockResolvedValue({ ok: false, status, json: async () => ({}) });
      await expect(ensureServer(4096, dependencies)).rejects.toThrow(
        "Could not verify or authenticate",
      );
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(mocks.execa).not.toHaveBeenCalled();
    },
  );

  it.each(["3.0.0", "unknown"])(
    "does not replace a listener reporting unsupported version %s",
    async (version) => {
      mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ healthy: true, version }) });
      await expect(getRunningServer(4096, dependencies)).rejects.toThrow(
        "Could not verify or authenticate",
      );
      await expect(ensureServer(4096, dependencies)).rejects.toThrow(
        "Could not verify or authenticate",
      );
      expect(mocks.kill).not.toHaveBeenCalled();
    },
  );

  it("times out while reading the health response body", async () => {
    mocks.fetch
      .mockResolvedValue({ ok: false, status: 404, json: async () => null })
      .mockImplementationOnce(async (_url, init) => ({
        ok: true,
        json: () =>
          new Promise<never>((_resolve, reject) => {
            init?.signal.addEventListener("abort", () => reject(init.signal.reason), {
              once: true,
            });
          }),
      }));
    const health = getServerHealth(4096, dependencies);
    await expect(health).resolves.toEqual({ healthy: false, authenticationRequired: true });
  });

  it("propagates cancellation without stopping or starting a server", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    mocks.fetch.mockImplementation(async (_url, init) => ({
      ok: true,
      json: () =>
        new Promise<never>((_resolve, reject) => {
          if (init?.signal.aborted) reject(init.signal.reason);
          else
            init?.signal.addEventListener("abort", () => reject(init.signal.reason), {
              once: true,
            });
        }),
    }));
    const result = ensureServer(4096, dependencies, controller.signal);
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    await expect(getRunningServer(4096, dependencies, controller.signal)).rejects.toBe(reason);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(mocks.execa).not.toHaveBeenCalled();
  });

  it("does not replace a stale server when cancelled during the version check", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ healthy: true, version: "1.17.7" }),
    });
    mocks.execa.mockImplementationOnce(async () => {
      controller.abort(reason);
      return { stdout: "2.5.1" };
    });
    await expect(ensureServer(4096, dependencies, controller.signal)).rejects.toBe(reason);
    expect(mocks.execa).toHaveBeenCalledTimes(1);
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("cancels v2 listener verification before authentication", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    mocks.fetch.mockResolvedValueOnce({ ok: true, json: async () => null }).mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ _tag: "UnauthorizedError", message: "Authentication required" }),
    });
    mocks.execa.mockImplementationOnce(async () => {
      controller.abort(reason);
      return { stdout: "" };
    });

    await expect(getServerHealth(4096, dependencies, controller.signal)).rejects.toBe(reason);
    expect(mocks.execa.mock.calls[0]?.[2]?.cancelSignal).toBe(controller.signal);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["caller", "timeout"])(
    "stops pending image lookups on %s cancellation",
    async (source) => {
      const controller = new AbortController();
      const timeout = new AbortController();
      const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
        ms === 5000 ? timeout.signal : originalTimeout(ms),
      );
      const reason = new Error("verification expired");
      mocks.fetch
        .mockResolvedValueOnce({ ok: true, json: async () => null })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ version: "2.5.1", pid: 12345 }),
        });
      mocks.execa.mockImplementation(async (command, args) => {
        if (command === "powershell") return { stdout: "12345\r\nC:\\bin\\opencode.exe" };
        if (command === "which" || command === "readlink") return { stdout: "/bin/opencode" };
        if (args?.includes("-d")) return { stdout: "ftxt\nn/bin/opencode" };
        return { stdout: `p12345\nu${process.geteuid?.()}\nf6\nn127.0.0.1:4096` };
      });
      let resolved = false;
      const realpath = async (path: string) => {
        queueMicrotask(() => (source === "caller" ? controller : timeout).abort(reason));
        await new Promise<void>((resolve) => setImmediate(resolve));
        resolved = true;
        return path;
      };

      const health = getServerHealth(4096, { ...dependencies, realpath }, controller.signal);
      if (source === "caller") await expect(health).rejects.toBe(reason);
      else await expect(health).resolves.toEqual({ healthy: false, authenticationRequired: true });
      expect(resolved).toBe(false);
    },
  );

  it("requires verified listener evidence even when legacy health advertises v2", async () => {
    const legacy = { healthy: true, version: "2.5.1" };
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => legacy });
    await expect(getServerHealth(4096, dependencies)).resolves.toEqual({
      healthy: false,
      authenticationRequired: true,
    });
    await expect(createV2Client(4096, legacy)).rejects.toThrow("Could not verify");
    await expect(getRunningServer(4096, dependencies)).rejects.toThrow("OPENCODE_PASSWORD");
    expect(mocks.fetch.mock.calls.every(([, init]) => init?.headers === undefined)).toBe(true);
  });

  it("never sends a configured password to an unrecognized listener", async () => {
    vi.stubEnv("OPENCODE_PASSWORD", "test-only-password");
    try {
      mocks.fetch.mockImplementation(async (url) =>
        url.endsWith("/global/health")
          ? { ok: true, json: async () => null }
          : {
              ok: false,
              status: 401,
              json: async () => ({ _tag: "UnauthorizedError", message: "Authentication required" }),
            },
      );
      mocks.execa.mockImplementation(async (command) => ({
        stdout: command === "lsof" ? "12345" : "node script.js /usr/bin/opencode serve --port 4096",
      }));

      await expect(getServerHealth(4096, dependencies)).resolves.toEqual({
        healthy: false,
        authenticationRequired: true,
      });
      expect(mocks.fetch.mock.calls.every(([, init]) => init?.headers === undefined)).toBe(true);
      await expect(ensureServer(4096, dependencies)).rejects.toThrow(
        "Could not verify or authenticate",
      );
      expect(mocks.kill).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform === "win32")(
    "requires one matching loopback owner, process image and server PID",
    async () => {
      const owner = process.geteuid?.();
      const current = `p12345\nu${owner}\nf6\nn127.0.0.1:4096`;
      mocks.fetch.mockImplementation(async (url) => ({
        ok: true,
        json: async () => (url.endsWith("/api/info") ? { version: "2.5.1", pid: 12345 } : null),
      }));
      for (const [listener, image] of [
        [current.replace("127.0.0.1", "127.0.0.2"), "/bin/opencode"],
        [current.replace(`u${owner}`, "u999999"), "/bin/opencode"],
        [current + "\np5678", "/bin/opencode"],
        [current, "/usr/bin/node"],
        [current, "/unrelated/opencode"],
        [current.replace("12345", "12346"), "/bin/opencode"],
      ] as const) {
        mocks.execa.mockImplementation(async (command, args) => {
          if (command === "which") return { stdout: "/bin/opencode" };
          if (command === "readlink") return { stdout: image };
          return { stdout: args?.includes("-d") ? "ftxt\nn" + image : listener };
        });
        await expect(getServerHealth(4096, dependencies)).resolves.toEqual({
          healthy: false,
          authenticationRequired: true,
        });
      }
      expect(mocks.fetch.mock.calls.every(([, init]) => init?.headers === undefined)).toBe(true);
    },
  );

  it("excludes implicit and relative Windows checkout paths from command lookup", async () => {
    const files = new Set(["opencode.exe", "repo\\opencode.exe", "C:\\bin\\opencode.cmd"]);
    const access = async (path: string) => {
      if (!files.has(path)) throw new Error("not found");
    };
    await expect(windowsOpenCode(';.;repo;"C:\\bin"', access)).resolves.toBe(
      "C:\\bin\\opencode.cmd",
    );
    await expect(windowsOpenCode(".;repo", access)).rejects.toThrow("opencode not found");
    vi.stubEnv("SystemRoot", "C:\\Windows");
    try {
      expect(windowsSystemTool("powershell")).toBe(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      );
      expect(() => windowsSystemTool("opencode")).toThrow("absolute");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("authenticates only after identifying an OpenCode serve listener", async () => {
    vi.stubEnv("OPENCODE_PASSWORD", "test-only-password");
    try {
      mocks.fetch.mockImplementation(async (url, init) => {
        if (url.endsWith("/global/health")) return { ok: true, json: async () => null };
        if (!init?.headers) {
          return {
            ok: false,
            status: 401,
            json: async () => ({ _tag: "UnauthorizedError", message: "Authentication required" }),
          };
        }
        return { ok: true, json: async () => ({ version: "2.5.1", pid: 12345 }) };
      });
      mocks.execa.mockImplementation(async (command, args) => {
        if (command === "powershell") return { stdout: "12345\r\nC:\\bin\\opencode.exe" };
        if (command === "readlink" || command === "which")
          return { stdout: "/usr/local/bin/opencode" };
        if (command === "lsof" && args?.includes("-d"))
          return { stdout: "p12345\nftxt\nn/usr/local/bin/opencode" };
        return { stdout: `p12345\nu${process.geteuid?.()}\nf6\nn127.0.0.1:4096` };
      });

      await expect(getServerHealth(4096, dependencies)).resolves.toEqual({
        healthy: true,
        version: "2.5.1",
        verifiedV2: {
          port: 4096,
          pid: 12345,
          authenticated: true,
          transport: expect.any(Function),
        },
      });
      expect(mocks.fetch.mock.calls[1]?.[1]?.headers).toBeUndefined();
      expect(mocks.fetch.mock.calls[1]?.[1]?.signal).not.toBe(
        mocks.fetch.mock.calls[2]?.[1]?.signal,
      );
      expect(mocks.fetch.mock.calls[2]?.[1]?.headers).toEqual({
        authorization: `Basic ${Buffer.from("opencode:test-only-password").toString("base64")}`,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("ensureServer", () => {
  beforeEach(() => {
    mocks.execa.mockReset();
    mocks.fetch.mockReset();
    mocks.writeFile.mockReset();
    mocks.readFile.mockReset();
    mocks.unlink.mockReset();
    mocks.existsSync.mockReset();
    mocks.ensureDiffOwlDir.mockReset();
    mocks.getDiffOwlDir.mockReset();
    mocks.kill.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    Reflect.deleteProperty(globalThis, "fetch");
    mocks.kill.mockReset();
  });

  it("handles fast detached server exits through the health-check failure path", async () => {
    vi.useFakeTimers();
    const rejection = Promise.reject(new Error("serve failed"));
    rejection.catch(() => {});
    const child = fakeServeChild(12345, rejection);

    mocks.ensureDiffOwlDir.mockResolvedValue("/tmp/diffowl");
    mocks.readFile.mockResolvedValue("12345");
    mocks.unlink.mockResolvedValue(undefined);
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.existsSync.mockReturnValue(false);
    mocks.execa.mockImplementation((command: string, args?: string[]) => {
      if (command === installed && args?.[0] === "--version")
        return Promise.resolve({ stdout: "1.17.7" });
      if (command === installed && args?.[0] === "serve") {
        return child;
      }
      return Promise.resolve({ stdout: "" });
    });
    mocks.fetch.mockRejectedValue(new Error("not running"));
    vi.stubGlobal("fetch", mocks.fetch);

    const result = expect(ensureServer(4096, dependencies)).rejects.toThrow(
      "Failed to start OpenCode server on port 4096",
    );
    await vi.runAllTimersAsync();

    await result;
    expect(child.unref).toHaveBeenCalled();
  });

  it("does not signal an unverified PID when a custom fetch resets", async () => {
    mocks.fetch.mockRejectedValue(new Error("connection reset"));
    mocks.execa.mockImplementation(async (command) => ({
      stdout:
        command === "lsof"
          ? "11111"
          : command === "netstat"
            ? netstatLine(4096, 11111)
            : "opencode serve",
    }));
    await expect(ensureServer(4096, dependencies)).rejects.toThrow("already in use");
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("keeps the shared server when another caller connects before startup is cancelled", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const child = fakeServeChild(22222);
    const cancelled = new Error("cancelled");
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.ensureDiffOwlDir.mockResolvedValue("/tmp/diffowl");
    mocks.readFile.mockResolvedValue("22222");
    mocks.unlink.mockResolvedValue(undefined);
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.execa.mockImplementation((command, args) => {
      if (command === installed && args?.[0] === "serve") return child;
      return Promise.resolve({ stdout: command === installed ? "1.19.6" : "" });
    });
    mocks.fetch.mockRejectedValueOnce(new Error("not listening")).mockResolvedValue({
      ok: true,
      json: async () => ({ healthy: true, version: "1.19.6" }),
    });
    const starting = ensureServer(4096, dependencies, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(child.unref).toHaveBeenCalledOnce();
    await expect(ensureServer(4096, dependencies)).resolves.toMatchObject({ healthy: true });
    controller.abort(cancelled);
    await expect(starting).rejects.toBe(cancelled);
    expect(child.kill).not.toHaveBeenCalled();
    expect(mocks.unlink).not.toHaveBeenCalled();
  });

  it("cleans up the v1 child and its own PID file when startup verification fails", async () => {
    vi.useFakeTimers();
    const child = fakeServeChild(22222);
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.ensureDiffOwlDir.mockResolvedValue("/tmp/diffowl");
    mocks.readFile.mockResolvedValue("22222");
    mocks.unlink.mockResolvedValue(undefined);
    mocks.fetch.mockRejectedValueOnce(new Error("not listening")).mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({}),
    });
    mocks.execa.mockImplementation((command, args) => {
      if (command === installed && args?.[0] === "serve") return child;
      return Promise.resolve({ stdout: command === installed ? "1.19.6" : "" });
    });
    const result = expect(ensureServer(4096, dependencies)).rejects.toThrow(
      "verify or authenticate",
    );
    await vi.runAllTimersAsync();
    await result;
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(mocks.unlink).toHaveBeenCalledWith(join("/tmp/diffowl", "server.pid"));
  });

  it("allows a slow unhealthy listener to release its port before spawning a replacement", async () => {
    vi.useFakeTimers();
    const child = fakeServeChild(22222);

    mocks.ensureDiffOwlDir.mockResolvedValue("/tmp/diffowl");
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.existsSync.mockReturnValue(true);
    mocks.readFile.mockResolvedValue("11111");
    mocks.unlink.mockResolvedValue(undefined);

    let healthChecks = 0;
    mocks.fetch.mockImplementation(async () => {
      healthChecks += 1;
      if (healthChecks === 1) {
        throw new Error("connection reset");
      }
      return {
        ok: true,
        json: async () => ({ healthy: true, version: "1.17.7" }),
      };
    });
    vi.stubGlobal("fetch", mocks.fetch);

    let lsofCalls = 0;
    let netstatCalls = 0;
    mocks.execa.mockImplementation((command: string, args?: string[]) => {
      if (command === installed && args?.[0] === "--version")
        return Promise.resolve({ stdout: "1.17.7" });
      if (command === "lsof") {
        lsofCalls += 1;
        // OpenCode 2 can keep the port for longer than five seconds after SIGTERM.
        return Promise.resolve({ stdout: lsofCalls <= 35 ? "11111\n" : "" });
      }
      if (command === "netstat") {
        netstatCalls += 1;
        return Promise.resolve({ stdout: netstatCalls <= 35 ? netstatLine(4096, 11111) : "" });
      }
      if (command === "ps") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      if (command === "powershell" || command === "wmic" || command === "tasklist") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      if (command === installed && args?.[0] === "serve") {
        return child;
      }
      return Promise.resolve({ stdout: "" });
    });

    mocks.kill.mockReturnValue(true);

    // A review started from a commit hook carries that commit's bindings.
    vi.stubEnv("GIT_DIR", "/author/.git/worktrees/linked");
    vi.stubEnv("GIT_INDEX_FILE", "/author/.git/worktrees/linked/index");
    vi.stubEnv("GIT_COMMON_DIR", "/author/.git");
    vi.stubEnv("GIT_OBJECT_DIRECTORY", "/author/.git/objects");

    const result = ensureServer(4096, withListener());
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({ healthy: true, version: "1.17.7" });
    vi.unstubAllEnvs();

    expect(mocks.kill).toHaveBeenCalledWith(11111, "SIGTERM");
    expect(mocks.unlink).toHaveBeenCalled();
    expect(mocks.execa).toHaveBeenCalledWith(
      installed,
      ["serve", "--port", "4096"],
      expect.objectContaining({ detached: true, extendEnv: false }),
    );
    // The server outlives this review and serves every later one, in any directory.
    const spawn = mocks.execa.mock.calls.find(
      ([command, args]) => command === installed && args?.[0] === "serve",
    );
    expect(spawn?.[2]?.env).toMatchObject({ PATH: process.env["PATH"] });
    expect(spawn?.[2]?.env).not.toHaveProperty("GIT_DIR");
    expect(spawn?.[2]?.env).not.toHaveProperty("GIT_INDEX_FILE");
    expect(spawn?.[2]?.env).not.toHaveProperty("GIT_COMMON_DIR");
    expect(spawn?.[2]?.env).not.toHaveProperty("GIT_OBJECT_DIRECTORY");
  });

  it("fails clearly when a non-opencode process occupies the port", async () => {
    mocks.fetch.mockRejectedValue(new Error("connection reset"));
    vi.stubGlobal("fetch", mocks.fetch);

    mocks.execa.mockImplementation((command: string) => {
      // findListenerPids: Unix lsof, Windows netstat
      if (command === "lsof") {
        return Promise.resolve({ stdout: "55555\n" });
      }
      if (command === "netstat") {
        return Promise.resolve({ stdout: netstatLine(4096, 55555) });
      }
      // isOpencodeProcess: Unix ps, Windows powershell/wmic/tasklist
      if (command === "ps") {
        return Promise.resolve({ stdout: "python -m http.server 4096" });
      }
      if (command === "powershell" || command === "wmic" || command === "tasklist") {
        return Promise.resolve({ stdout: "python -m http.server 4096" });
      }
      return Promise.resolve({ stdout: "" });
    });

    await expect(ensureServer(4096, dependencies)).rejects.toThrow(
      "Port 4096 is already in use by a non-OpenCode process.",
    );
    expect(mocks.execa).not.toHaveBeenCalledWith(
      installed,
      ["serve", "--port", "4096"],
      expect.anything(),
    );
  });

  it("does not start an unverified OpenCode version", async () => {
    mocks.fetch.mockRejectedValue(new Error("not running"));
    mocks.ensureDiffOwlDir.mockResolvedValue("/tmp/diffowl");
    mocks.execa.mockImplementation(async (command) => ({
      stdout: command === installed ? "unknown" : "",
    }));
    await expect(ensureServer(4096, dependencies)).rejects.toThrow(
      "Could not determine the installed OpenCode version",
    );
    expect(mocks.execa).not.toHaveBeenCalledWith(
      installed,
      ["serve", "--port", "4096"],
      expect.anything(),
    );
  });

  it("fails clearly when an unhealthy opencode listener cannot be stopped", async () => {
    mocks.fetch.mockRejectedValue(new Error("connection reset"));
    vi.stubGlobal("fetch", mocks.fetch);

    mocks.execa.mockImplementation((command: string) => {
      // findListenerPids: Unix lsof, Windows netstat
      if (command === "lsof") {
        return Promise.resolve({ stdout: "11111\n" });
      }
      if (command === "netstat") {
        return Promise.resolve({ stdout: netstatLine(4096, 11111) });
      }
      // isOpencodeProcess: Unix ps, Windows powershell/wmic/tasklist
      if (command === "ps") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      if (command === "powershell" || command === "wmic" || command === "tasklist") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      return Promise.resolve({ stdout: "" });
    });

    mocks.kill.mockImplementation(() => {
      throw new Error("operation not permitted");
    });

    await expect(ensureServer(4096, withListener())).rejects.toThrow(
      "Could not stop unhealthy OpenCode server on port 4096: operation not permitted",
    );
    expect(mocks.execa).not.toHaveBeenCalledWith(
      installed,
      ["serve", "--port", "4096"],
      expect.anything(),
    );
  });

  it("spawns when an unhealthy listener exits before signal delivery", async () => {
    vi.useFakeTimers();
    const child = fakeServeChild(22222);

    mocks.ensureDiffOwlDir.mockResolvedValue("/tmp/diffowl");
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.existsSync.mockReturnValue(false);

    let healthChecks = 0;
    mocks.fetch.mockImplementation(async () => {
      healthChecks += 1;
      if (healthChecks === 1) {
        throw new Error("connection reset");
      }
      return {
        ok: true,
        json: async () => ({ healthy: true, version: "1.17.7" }),
      };
    });
    vi.stubGlobal("fetch", mocks.fetch);

    let lsofCalls = 0;
    let netstatCalls = 0;
    mocks.execa.mockImplementation((command: string, args?: string[]) => {
      if (command === installed && args?.[0] === "--version")
        return Promise.resolve({ stdout: "1.17.7" });
      // findListenerPids: Unix lsof, Windows netstat — listener gone on recheck
      if (command === "lsof") {
        lsofCalls += 1;
        return Promise.resolve({ stdout: lsofCalls === 1 ? "11111\n" : "" });
      }
      if (command === "netstat") {
        netstatCalls += 1;
        return Promise.resolve({ stdout: netstatCalls === 1 ? netstatLine(4096, 11111) : "" });
      }
      // isOpencodeProcess: Unix ps, Windows powershell/wmic/tasklist
      if (command === "ps") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      if (command === "powershell" || command === "wmic" || command === "tasklist") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      if (command === installed && args?.[0] === "serve") {
        return child;
      }
      return Promise.resolve({ stdout: "" });
    });

    mocks.kill.mockImplementation(() => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });

    const result = ensureServer(4096, withListener());
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({ healthy: true, version: "1.17.7" });
    expect(mocks.execa).toHaveBeenCalledWith(
      installed,
      ["serve", "--port", "4096"],
      expect.objectContaining({ detached: true }),
    );
  });

  it.each(["1.17.7", "1.17.7-rc.1+build.7"])(
    "reuses a healthy server at matching version %s",
    async (version) => {
      mocks.fetch.mockResolvedValue({
        ok: true,
        json: async () => ({ healthy: true, version }),
      });
      mocks.execa.mockImplementation((command: string, args?: string[]) => {
        if (command === installed && args?.[0] === "--version") {
          return Promise.resolve({ stdout: version + "\n" });
        }
        return Promise.resolve({ stdout: "" });
      });
      vi.stubGlobal("fetch", mocks.fetch);

      await expect(ensureServer(4096, dependencies)).resolves.toEqual({ healthy: true, version });
      expect(mocks.execa).toHaveBeenCalledWith(
        installed,
        ["--version"],
        expect.objectContaining({ timeout: 5000, cancelSignal: expect.any(AbortSignal) }),
      );
      expect(mocks.execa).not.toHaveBeenCalledWith(
        installed,
        ["serve", "--port", "4096"],
        expect.anything(),
      );
    },
  );

  it.each(["unhealthy", "stale", "managed"])(
    "preserves the %s listener when cancelled during process inspection",
    async (kind) => {
      const controller = new AbortController();
      const reason = new Error("cancelled");
      mocks.fetch.mockResolvedValue({
        ok: true,
        json: async () => ({ healthy: kind !== "unhealthy", version: "1.15.13" }),
      });
      mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
      mocks.existsSync.mockReturnValue(kind === "managed");
      mocks.readFile.mockResolvedValue("11111");
      mocks.execa.mockImplementation(async (command) => {
        if (command === installed) return { stdout: "1.17.7" };
        if (command === "lsof") return { stdout: "11111\n" };
        if (command === "netstat") return { stdout: netstatLine(4096, 11111) };
        controller.abort(reason);
        return { stdout: "opencode serve --port 4096" };
      });
      mocks.kill.mockImplementation((_pid, signal) => {
        if (signal === "SIGTERM") throw new Error("listener was terminated");
        return true;
      });
      await expect(ensureServer(4096, withListener(), controller.signal)).rejects.toBe(reason);
      expect(mocks.kill).not.toHaveBeenCalledWith(11111, "SIGTERM");
    },
  );

  it("restarts a stale server when health and CLI versions differ", async () => {
    vi.useFakeTimers();
    const child = fakeServeChild(22222);

    mocks.ensureDiffOwlDir.mockResolvedValue("/tmp/diffowl");
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.existsSync.mockReturnValue(false);

    let healthChecks = 0;
    mocks.fetch.mockImplementation(async () => {
      healthChecks += 1;
      if (healthChecks === 1) {
        return {
          ok: true,
          json: async () => ({ healthy: true, version: "1.15.13" }),
        };
      }
      if (healthChecks <= 3) {
        return { ok: false, json: async () => ({}) };
      }
      return {
        ok: true,
        json: async () => ({ healthy: true, version: "1.17.7" }),
      };
    });
    vi.stubGlobal("fetch", mocks.fetch);

    let lsofCalls = 0;
    let netstatCalls = 0;
    mocks.execa.mockImplementation((command: string, args?: string[]) => {
      if (command === installed && args?.[0] === "--version") {
        return Promise.resolve({ stdout: "1.17.7\n" });
      }
      // findOpencodeListenerPid: Unix
      if (command === "lsof") {
        lsofCalls += 1;
        return Promise.resolve({ stdout: lsofCalls === 1 ? "11111\n" : "" });
      }
      // findOpencodeListenerPidWindows
      if (command === "netstat") {
        netstatCalls += 1;
        return Promise.resolve({ stdout: netstatCalls === 1 ? netstatLine(4096, 11111) : "" });
      }
      // isOpencodeProcess: Unix
      if (command === "ps") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      // isOpencodeProcess: Windows (powershell tried first, then wmic, then tasklist)
      if (command === "powershell" || command === "wmic" || command === "tasklist") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      if (command === installed && args?.[0] === "serve") {
        return child;
      }
      return Promise.resolve({ stdout: "" });
    });

    mocks.kill.mockReturnValue(true);

    const result = ensureServer(4096, withListener());
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({ healthy: true, version: "1.17.7" });

    expect(mocks.kill).toHaveBeenCalledWith(11111, "SIGTERM");
    expect(mocks.execa).toHaveBeenCalledWith(
      installed,
      ["serve", "--port", "4096"],
      expect.objectContaining({ detached: true }),
    );
  });

  it("fails when a stale server does not release its port in time", async () => {
    vi.useFakeTimers();

    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.existsSync.mockReturnValue(false);
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ healthy: true, version: "1.15.13" }),
    });
    vi.stubGlobal("fetch", mocks.fetch);

    mocks.execa.mockImplementation((command: string, args?: string[]) => {
      if (command === installed && args?.[0] === "--version") {
        return Promise.resolve({ stdout: "1.17.7\n" });
      }
      // findOpencodeListenerPid: Unix
      if (command === "lsof") {
        return Promise.resolve({ stdout: "11111\n" });
      }
      // findOpencodeListenerPidWindows
      if (command === "netstat") {
        return Promise.resolve({ stdout: netstatLine(4096, 11111) });
      }
      // isOpencodeProcess: Unix
      if (command === "ps") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      // isOpencodeProcess: Windows
      if (command === "powershell" || command === "wmic" || command === "tasklist") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      return Promise.resolve({ stdout: "" });
    });

    mocks.kill.mockReturnValue(true);

    const result = expect(ensureServer(4096, withListener())).rejects.toThrow(
      "OpenCode server on port 4096 did not stop within",
    );
    await vi.runAllTimersAsync();
    await result;
  });

  it("fails clearly when a stale server cannot be stopped", async () => {
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.existsSync.mockReturnValue(false);
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ healthy: true, version: "1.15.13" }),
    });
    vi.stubGlobal("fetch", mocks.fetch);

    mocks.execa.mockImplementation((command: string, args?: string[]) => {
      if (command === installed && args?.[0] === "--version") {
        return Promise.resolve({ stdout: "1.17.7\n" });
      }
      if (command === "lsof" || command === "netstat") {
        return Promise.resolve({ stdout: "" });
      }
      return Promise.resolve({ stdout: "" });
    });

    await expect(ensureServer(4096, withListener())).rejects.toThrow(
      "Could not locate or stop stale OpenCode server on port 4096.",
    );
  });
});

describe("stopServer", () => {
  beforeEach(() => {
    mocks.execa.mockReset();
    mocks.existsSync.mockReset();
    mocks.readFile.mockReset();
    mocks.unlink.mockReset();
    mocks.getDiffOwlDir.mockReset();
    mocks.kill.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("falls back to the port listener when no managed pid file exists", async () => {
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.existsSync.mockReturnValue(false);
    mocks.fetch.mockResolvedValue({ ok: false, json: async () => ({}) });
    vi.stubGlobal("fetch", mocks.fetch);
    let lsofCalls = 0;
    let netstatCalls = 0;
    mocks.execa.mockImplementation((command: string) => {
      // findOpencodeListenerPid: Unix
      if (command === "lsof") {
        lsofCalls += 1;
        return Promise.resolve({ stdout: lsofCalls === 1 ? "33333\n" : "" });
      }
      // findOpencodeListenerPidWindows
      if (command === "netstat") {
        netstatCalls += 1;
        return Promise.resolve({ stdout: netstatCalls === 1 ? netstatLine(4096, 33333) : "" });
      }
      // isOpencodeProcess: Unix
      if (command === "ps") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      // isOpencodeProcess: Windows
      if (command === "powershell" || command === "wmic" || command === "tasklist") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      return Promise.resolve({ stdout: "" });
    });

    mocks.kill.mockReturnValue(true);

    await expect(stopServer(4096, dependencies)).resolves.toBe(true);
    expect(mocks.kill).toHaveBeenCalledWith(33333, "SIGTERM");
  });

  it("returns true when managed server kill succeeds but pid file cleanup fails", async () => {
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.existsSync.mockReturnValue(true);
    mocks.readFile.mockResolvedValue("44444");
    mocks.unlink.mockRejectedValue(new Error("permission denied"));
    mocks.fetch.mockResolvedValue({ ok: false, json: async () => ({}) });
    vi.stubGlobal("fetch", mocks.fetch);
    mocks.execa.mockImplementation((command: string) => {
      // isOpencodeProcess: Unix
      if (command === "ps") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      // isOpencodeProcess: Windows
      if (command === "powershell" || command === "wmic" || command === "tasklist") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      return Promise.resolve({ stdout: "" });
    });

    mocks.kill.mockReturnValue(true);

    await expect(stopServer(4096, dependencies)).resolves.toBe(true);
    expect(mocks.unlink).toHaveBeenCalled();
  });
});

describe("Windows listener discovery", () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

  function windowsTable(rows: string[]): string {
    const header = [
      "Active Connections",
      "",
      "  Proto  Local Address          Foreign Address        State           PID",
    ];
    return [...header, ...rows].join("\r\n") + "\r\n";
  }

  /** Answers netstat with `table` on the first call and an empty table afterwards (port freed). */
  function stubWindowsNetstat(table: string): void {
    let netstatCalls = 0;
    mocks.execa.mockImplementation((command: string) => {
      if (command === "netstat") {
        netstatCalls += 1;
        return Promise.resolve({ stdout: netstatCalls === 1 ? table : "" });
      }
      if (command === "powershell" || command === "wmic" || command === "tasklist") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      return Promise.resolve({ stdout: "" });
    });
  }

  beforeEach(() => {
    // findListenerPids branches on process.platform, so the netstat parser is otherwise
    // only reachable on Windows hosts.
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    mocks.execa.mockReset();
    mocks.existsSync.mockReset();
    mocks.getDiffOwlDir.mockReset();
    mocks.kill.mockReset();
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.existsSync.mockReturnValue(false);
    mocks.kill.mockReturnValue(true);
  });

  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
    vi.restoreAllMocks();
  });

  it.each([
    ["IPv4 wildcard", "0.0.0.0:4096", "0.0.0.0:0"],
    ["IPv4 loopback", "127.0.0.1:4096", "0.0.0.0:0"],
    ["IPv6 wildcard", "[::]:4096", "[::]:0"],
    ["IPv6 loopback", "[::1]:4096", "[::]:0"],
  ])("stops the listener on a %s endpoint", async (_name, local, foreign) => {
    stubWindowsNetstat(
      windowsTable([`  TCP    ${local}           ${foreign}              LISTENING       7001`]),
    );

    await expect(stopServer(4096, dependencies)).resolves.toBe(true);
    expect(mocks.kill).toHaveBeenCalledTimes(1);
    expect(mocks.kill).toHaveBeenCalledWith(7001, "SIGTERM");
  });

  it("accepts TCPv6-labelled rows such as those from `netstat -p tcpv6`", async () => {
    stubWindowsNetstat(
      windowsTable([
        "  TCPv6  [::]:40960             [::]:0                 LISTENING       1001",
        "  TCPv6  [::1]:4096             [::]:0                 LISTENING       7003",
      ]),
    );

    await expect(stopServer(4096, dependencies)).resolves.toBe(true);
    expect(mocks.kill).toHaveBeenCalledTimes(1);
    expect(mocks.kill).toHaveBeenCalledWith(7003, "SIGTERM");
  });

  it("ignores prefix-colliding ports, foreign-endpoint matches, and non-listening rows", async () => {
    stubWindowsNetstat(
      windowsTable([
        "  TCP    0.0.0.0:40960          0.0.0.0:0              LISTENING       1001",
        "  TCP    [::]:40960             [::]:0                 LISTENING       1002",
        "  TCP    0.0.0.0:14096          0.0.0.0:0              LISTENING       1003",
        "  TCP    [::1]:14096            [::]:0                 LISTENING       1004",
        "  TCP    0.0.0.0:8080           127.0.0.1:4096         LISTENING       1005",
        "  TCP    127.0.0.1:50000        127.0.0.1:4096         ESTABLISHED     1006",
        "  TCP    127.0.0.1:4096         127.0.0.1:50001        ESTABLISHED     1007",
        "  TCP    127.0.0.1:4096         127.0.0.1:50002        TIME_WAIT       0",
        "  UDP    0.0.0.0:4096           *:*                                    1008",
      ]),
    );

    await expect(stopServer(4096, dependencies)).resolves.toBe(false);
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("selects only the exact-port listener from a mixed table", async () => {
    stubWindowsNetstat(
      windowsTable([
        "  TCP    0.0.0.0:40960          0.0.0.0:0              LISTENING       1001",
        "  TCP    0.0.0.0:8080           127.0.0.1:4096         LISTENING       1005",
        "  TCP    127.0.0.1:4096         127.0.0.1:50001        ESTABLISHED     1007",
        "  TCP    [::1]:4096             [::]:0                 LISTENING       7002",
      ]),
    );

    await expect(stopServer(4096, dependencies)).resolves.toBe(true);
    expect(mocks.kill).toHaveBeenCalledTimes(1);
    expect(mocks.kill).toHaveBeenCalledWith(7002, "SIGTERM");
  });
});

describe("process inspection cancellation", () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

  beforeEach(() => {
    mocks.execa.mockReset();
    mocks.fetch.mockReset();
    mocks.existsSync.mockReset();
    mocks.readFile.mockReset();
    mocks.unlink.mockReset();
    mocks.kill.mockReset();
    mocks.fetch.mockRejectedValue(new Error("not running"));
    mocks.existsSync.mockReturnValue(false);
  });

  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
    vi.restoreAllMocks();
  });

  it.each([
    ["win32", "netstat"],
    ["win32", "powershell"],
    ["win32", "wmic"],
    ["win32", "tasklist"],
    ["darwin", "lsof"],
    ["darwin", "ps"],
  ])("cancels a pending %s %s inspection without falling back", async (platform, command) => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const cancelled = vi.fn();
    mocks.execa.mockImplementation((actual, _args, options) => {
      if (actual === command) {
        return new Promise((resolve, reject) => {
          options?.cancelSignal?.addEventListener(
            "abort",
            () => {
              cancelled();
              reject(new Error("inspection aborted"));
            },
            { once: true },
          );
          controller.abort(reason);
          // Finish even if the command never received a cancellation signal.
          resolve({ stdout: "" });
        });
      }
      if (actual === "netstat") return Promise.resolve({ stdout: netstatLine(4096, 11111) });
      if (actual === "lsof") return Promise.resolve({ stdout: "11111\n" });
      return Promise.resolve({ stdout: "" });
    });

    await expect(stopServer(4096, dependencies, controller.signal)).rejects.toBe(reason);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(mocks.execa.mock.calls.at(-1)?.[0]).toBe(command);
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it.each(["empty output", "command failure"])(
    "does not try another Windows inspector after cancellation with %s",
    async (outcome) => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      const controller = new AbortController();
      const reason = new Error("cancelled");
      mocks.execa.mockImplementation((command) => {
        if (command === "netstat") return Promise.resolve({ stdout: netstatLine(4096, 11111) });
        if (command === "powershell") {
          controller.abort(reason);
          return outcome === "command failure"
            ? Promise.reject(new Error("inspection failed"))
            : Promise.resolve({ stdout: "" });
        }
        return Promise.resolve({ stdout: "opencode" });
      });

      await expect(stopServer(4096, dependencies, controller.signal)).rejects.toBe(reason);
      expect(mocks.execa.mock.calls.map(([command]) => command)).toEqual(["netstat", "powershell"]);
      expect(mocks.kill).not.toHaveBeenCalled();
    },
  );

  it("retains the managed PID file when inspection is cancelled", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const controller = new AbortController();
    const reason = new Error("cancelled");
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.existsSync.mockReturnValue(true);
    mocks.readFile.mockResolvedValue("11111");
    mocks.kill.mockReturnValue(true);
    mocks.execa.mockImplementation(async () => {
      controller.abort(reason);
      throw new Error("inspection failed");
    });

    await expect(stopServer(4096, dependencies, controller.signal)).rejects.toBe(reason);
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith(11111, 0);
    expect(mocks.unlink).not.toHaveBeenCalled();
    expect(mocks.execa).toHaveBeenCalledTimes(1);
  });
});

describe("OpenCode executable lifecycle", () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

  beforeEach(() => {
    mocks.execa.mockReset();
    mocks.fetch.mockReset();
    mocks.writeFile.mockReset();
    mocks.readFile.mockReset();
    mocks.unlink.mockReset();
    mocks.existsSync.mockReset();
    mocks.ensureDiffOwlDir.mockReset();
    mocks.getDiffOwlDir.mockReset();
    mocks.kill.mockReset();
    mocks.ensureDiffOwlDir.mockResolvedValue("/tmp/diffowl");
    mocks.getDiffOwlDir.mockReturnValue("/tmp/diffowl");
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.readFile.mockResolvedValue("");
  });

  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.skipIf(process.platform === "win32")(
    "reports a deleted Linux image without sending credentials or stopping the listener",
    async () => {
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      vi.stubEnv("OPENCODE_PASSWORD", "test-only-password");
      mocks.fetch.mockImplementation(async (url) =>
        url.endsWith("/global/health")
          ? { ok: true, json: async () => null }
          : {
              ok: false,
              status: 401,
              json: async () => ({ _tag: "UnauthorizedError", message: "Authentication required" }),
            },
      );
      mocks.execa.mockImplementation(async (command) => {
        if (command === "lsof")
          return { stdout: `p12345\nu${process.geteuid?.()}\nf6\nn127.0.0.1:4096` };
        if (command === "readlink") return { stdout: "/usr/local/bin/opencode (deleted)" };
        if (command === "which") return { stdout: "/usr/local/bin/opencode" };
        return { stdout: "" };
      });

      await expect(ensureServer(4096, dependencies)).rejects.toThrow(
        /deleted executable.*stop.*restart/i,
      );
      expect(mocks.fetch.mock.calls.every(([, init]) => init?.headers === undefined)).toBe(true);
      expect(mocks.kill).not.toHaveBeenCalled();
    },
  );

  it("checks the Windows listener and connected socket in one process before health", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    // Simulate a cold CIM query that outlasts the usual five-second connection budget.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms <= 5000 ? AbortSignal.abort() : timeout(ms),
    );
    mocks.execa.mockResolvedValue({ stdout: "11111\r\nC:\\bin\\opencode.exe" });
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ healthy: true, version: "1.19.6" }),
    });

    const health = await getRunningServer(4096, {
      ...withListener(),
      pinListener: true,
      execa: mocks.execa,
    });

    expect(mocks.fetch.mock.calls[0]?.[1]?.signal.aborted).toBe(false);
    expect(health?.listenerPid).toBe(11111);
    expect(mocks.execa).toHaveBeenCalledOnce();
    expect(mocks.execa).toHaveBeenCalledWith(
      "powershell",
      expect.arrayContaining([expect.stringMatching(/4096[\s\S]*55555/)]),
      expect.objectContaining({ timeout: 10_000, cancelSignal: expect.any(AbortSignal) }),
    );
  });

  it("uses the normal Windows inspection deadline once health pins the listener", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const image = "C:\\bin\\opencode.exe";
    mocks.execa.mockResolvedValue({ stdout: "11111\r\n" + image });
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ healthy: true, version: "2.5.1", pid: 11111 }),
    });
    const health = await getRunningServer(4096, {
      ...withListener(),
      pinListener: true,
      windowsOpenCode: async () => image,
      execa: mocks.execa,
    });

    expect(health?.verifiedV2?.pid).toBe(11111);
    expect(mocks.execa.mock.calls.map(([, , options]) => options?.timeout)).toEqual([10_000, 5000]);
  });

  it("ends a stalled Windows PATH search at the verification deadline", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const caller = new AbortController();
    const timeout = new AbortController();
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (ms === 5000 ? timeout.signal : originalTimeout(ms)));
    let finishAccess = () => {};
    const access = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishAccess = resolve;
          queueMicrotask(() => timeout.abort(new Error("lookup expired")));
        }),
    );
    const realpath = vi.fn(async (path: string) => path);
    mocks.fetch.mockImplementation(async (url) => ({
      ok: true,
      json: async () => (url.endsWith("/api/info") ? { version: "2.5.1", pid: 12345 } : null),
    }));
    mocks.execa.mockResolvedValue({ stdout: "12345\r\nC:\\slow\\opencode.exe" });

    const health = getServerHealth(
      4096,
      {
        ...dependencies,
        access,
        realpath,
        windowsOpenCode: (signal) => windowsOpenCode("C:\\slow;C:\\later", access, signal),
      },
      caller.signal,
    );
    await expect(health).resolves.toEqual({ healthy: false, authenticationRequired: true });
    expect(caller.signal.aborted).toBe(false);
    expect(timeoutSpy.mock.calls.filter(([ms]) => ms === 5000)).toHaveLength(1);
    expect(access).toHaveBeenCalledExactlyOnceWith("C:\\slow\\opencode.exe");
    finishAccess();
    await Promise.resolve();
    await Promise.resolve();
    expect(access).toHaveBeenCalledTimes(1);
    expect(realpath).not.toHaveBeenCalled();
  });

  it.each([
    [
      "global",
      "C:\\node\\opencode.cmd",
      "C:\\node\\node_modules\\@opencode\\cli\\bin\\opencode.exe",
    ],
    [
      "global .bin",
      "C:\\tools\\.bin\\opencode.cmd",
      "C:\\tools\\.bin\\node_modules\\@opencode\\cli\\bin\\opencode.exe",
    ],
    [
      "local",
      "C:\\project\\node_modules\\.bin\\opencode.cmd",
      "C:\\project\\node_modules\\@opencode\\cli\\bin\\opencode.exe",
    ],
  ])(
    "launches and verifies the native executable for a Windows %s npm shim",
    async (_kind, shim, executable) => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      vi.stubEnv("OPENCODE_PASSWORD", "test-only-password");
      vi.useFakeTimers();
      let started = false;
      const child = fakeServeChild(12345);
      const windowsDependencies = {
        ...dependencies,
        windowsOpenCode: async () => shim,
        access: async (path: string) => {
          if (path !== executable) throw new Error("not found");
        },
      };
      mocks.fetch.mockImplementation(async (url) => {
        if (!started) throw new Error("not listening");
        return {
          ok: true,
          json: async () => (url.endsWith("/api/info") ? { version: "2.5.1", pid: 12345 } : null),
        };
      });
      mocks.execa.mockImplementation((command, args) => {
        if (command === shim && args?.[0] === "--version")
          return Promise.resolve({ stdout: "2.5.1" });
        if (args?.[0] === "serve") {
          started = true;
          return child;
        }
        if (command === "powershell") return Promise.resolve({ stdout: `12345\r\n${executable}` });
        return Promise.resolve({ stdout: "" });
      });

      const result = expect(ensureServer(4096, windowsDependencies)).resolves.toEqual({
        healthy: true,
        version: "2.5.1",
        verifiedV2: {
          port: 4096,
          pid: 12345,
          authenticated: false,
          transport: expect.any(Function),
        },
      });
      await vi.runAllTimersAsync();
      await result;
      expect(mocks.execa).toHaveBeenCalledWith(
        executable,
        ["serve", "--port", "4096"],
        expect.objectContaining({ detached: true }),
      );
      expect(mocks.execa).not.toHaveBeenCalledWith(
        shim,
        ["serve", "--port", "4096"],
        expect.anything(),
      );
      expect(mocks.writeFile).toHaveBeenCalledWith(
        join("/tmp/diffowl", "server.pid"),
        "12345",
        "utf-8",
      );
    },
  );

  it("verifies a stale Windows v1 listener against the opencode-ai shim before restart", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const shim = "C:\\node\\opencode.cmd";
    const image = "C:\\node\\node_modules\\opencode-ai\\bin\\opencode.exe";
    const access = vi.fn(async (path: string) => {
      if (path !== image) throw new Error("not found");
    });
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ healthy: true, version: "1.17.7" }),
    });
    mocks.execa.mockImplementation(async (command) => {
      if (command === shim) return { stdout: "1.19.6" };
      if (command === "netstat") return { stdout: netstatLine(4096, 11111) };
      return { stdout: image + " serve --port 4096" };
    });
    mocks.kill.mockImplementation(() => {
      throw new Error("restart attempted");
    });
    await expect(
      ensureServer(4096, {
        ...withListener(image),
        windowsOpenCode: async () => shim,
        access,
      }),
    ).rejects.toThrow("restart attempted");
    expect(access).toHaveBeenCalledExactlyOnceWith(image);
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith(11111, "SIGTERM");
  });

  it("owns the native Windows v1 child through a failed health check", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    vi.useFakeTimers();
    const shim = "C:\\node\\opencode.cmd";
    const executable = "C:\\node\\node_modules\\opencode-ai\\bin\\opencode.exe";
    const child = fakeServeChild(12345);
    mocks.readFile.mockResolvedValue("12345");
    mocks.unlink.mockResolvedValue(undefined);
    mocks.fetch.mockRejectedValueOnce(new Error("not listening")).mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({}),
    });
    mocks.execa.mockImplementation((command, args) => {
      if (command === shim && args?.[0] === "--version")
        return Promise.resolve({ stdout: "1.17.7" });
      if (args?.[0] === "serve") return child;
      return Promise.resolve({ stdout: "" });
    });
    const result = expect(
      ensureServer(4096, {
        ...dependencies,
        windowsOpenCode: async () => shim,
        access: async (path) => {
          if (path !== executable) throw new Error("not found");
        },
      }),
    ).rejects.toThrow("verify or authenticate");
    await vi.runAllTimersAsync();
    await result;
    expect(mocks.execa).toHaveBeenCalledWith(
      executable,
      ["serve", "--port", "4096"],
      expect.objectContaining({ detached: true }),
    );
    expect(mocks.execa).not.toHaveBeenCalledWith(
      shim,
      ["serve", "--port", "4096"],
      expect.anything(),
    );
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(mocks.unlink).toHaveBeenCalledWith(join("/tmp/diffowl", "server.pid"));
  });

  it("refuses to launch an OpenCode 2 shim when its native executable is missing", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    const shim = "C:\\node\\opencode.cmd";
    mocks.fetch.mockRejectedValue(new Error("not listening"));
    mocks.execa.mockImplementation(async (command, args) => ({
      stdout: command === shim && args?.[0] === "--version" ? "2.5.1" : "",
    }));
    await expect(
      ensureServer(4096, { ...dependencies, windowsOpenCode: async () => shim }),
    ).rejects.toThrow("Could not locate the OpenCode 2 executable");
    expect(mocks.execa.mock.calls.some(([, args]) => args?.[0] === "serve")).toBe(false);
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });
});
