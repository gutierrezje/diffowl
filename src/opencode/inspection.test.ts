import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ensureServer, getServerHealth, getRunningServer } from "./server.js";
import { fakeServeChild, netstatLine, useServerFixture, v1Health } from "./server.test-support.js";
import { windowsOpenCode, windowsSystemTool } from "./windows-tools.js";

const { mocks, dependencies, withListener } = useServerFixture();

describe("OpenCode executable lifecycle", () => {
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
});

describe("Windows executable lifecycle", () => {
  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  });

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
    expect(windowsSystemTool("powershell")).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(() => windowsSystemTool("opencode")).toThrow("absolute");
  });

  it("checks the Windows listener and connected socket in one process before health", async () => {
    // Simulate a cold CIM query that outlasts the usual five-second connection budget.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms <= 5000 ? AbortSignal.abort() : timeout(ms),
    );
    mocks.execa.mockResolvedValue({ stdout: "11111\r\nC:\\bin\\opencode.exe" });
    mocks.fetch.mockResolvedValue(v1Health("1.19.6"));

    const health = await getRunningServer(4096, {
      ...withListener(),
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
    const image = "C:\\bin\\opencode.exe";
    mocks.execa.mockResolvedValue({ stdout: "11111\r\n" + image });
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ healthy: true, version: "2.5.1", pid: 11111 }),
    });
    const health = await getRunningServer(4096, {
      ...withListener(),
      windowsOpenCode: async () => image,
      execa: mocks.execa,
    });

    expect(health?.listenerPid).toBe(11111);
    expect(mocks.execa.mock.calls.map(([, , options]) => options?.timeout)).toEqual([
      10_000, 5000, 5000,
    ]);
  });

  it("ends a stalled Windows PATH search at the verification deadline", async () => {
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
        protocol: "v2",
        version: "2.5.1",
        port: 4096,
        listenerPid: 12345,
        authenticated: false,
        transport: expect.objectContaining({ fetch: expect.any(Function) }),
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
    const shim = "C:\\node\\opencode.cmd";
    const image = "C:\\node\\node_modules\\opencode-ai\\bin\\opencode.exe";
    const access = vi.fn(async (path: string) => {
      if (path !== image) throw new Error("not found");
    });
    mocks.fetch.mockResolvedValue(v1Health("1.17.7"));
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

  it.each([
    ["1.17.7", "opencode-ai"],
    ["2.5.1", "@opencode\\cli"],
  ])("refuses to launch a Windows %s shim without its native executable", async (version, pkg) => {
    const shim = "C:\\node\\opencode.cmd";
    const access = vi.fn(async () => {
      throw new Error("not found");
    });
    mocks.fetch.mockRejectedValue(new Error("not listening"));
    mocks.execa.mockImplementation(async (command, args) => ({
      stdout: command === shim && args?.[0] === "--version" ? version : "",
    }));
    await expect(
      ensureServer(4096, { ...dependencies, windowsOpenCode: async () => shim, access }),
    ).rejects.toThrow(/Could not locate the OpenCode [12] executable.*Reinstall/);
    expect(access).toHaveBeenCalledExactlyOnceWith(
      "C:\\node\\node_modules\\" + pkg + "\\bin\\opencode.exe",
    );
    expect(mocks.execa.mock.calls.some(([, args]) => args?.[0] === "serve")).toBe(false);
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });
});
