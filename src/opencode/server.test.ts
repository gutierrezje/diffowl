import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureServer,
  getServerHealth,
  getRunningServer,
  stopServer,
  type ServerDependencies,
} from "./server.js";
import {
  fakeServeChild,
  installed,
  netstatConnection,
  netstatLine,
  useServerFixture,
  v1Health,
} from "./server.test-support.js";

const { mocks, dependencies, withListener, pidFile } = useServerFixture();

describe("getServerHealth", () => {
  it("returns health and version from the server endpoint", async () => {
    mocks.fetch.mockResolvedValue(v1Health("1.17.7"));

    await expect(getServerHealth(4096, dependencies)).resolves.toEqual({
      healthy: true,
      protocol: "v1",
      version: "1.17.7",
      transport: expect.objectContaining({ fetch: expect.any(Function) }),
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
      mocks.fetch.mockResolvedValue(v1Health(version));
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
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    mocks.fetch
      .mockResolvedValue({ ok: false, status: 404, json: async () => null })
      .mockImplementationOnce(async (_url, init) => ({
        ok: true,
        json: () =>
          new Promise<never>((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(init.signal.reason), {
              once: true,
            });
            queueMicrotask(() => timeout.abort());
          }),
      }));
    await expect(getServerHealth(4096, dependencies)).resolves.toEqual({
      healthy: false,
      authenticationRequired: true,
    });
  });

  it("propagates cancellation without stopping or starting a server", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    mocks.fetch.mockImplementation(async (_url, init) => ({
      ok: true,
      json: () =>
        new Promise<never>((_resolve, reject) => {
          if (init.signal.aborted) reject(init.signal.reason);
          else
            init.signal.addEventListener("abort", () => reject(init.signal.reason), {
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
    mocks.fetch.mockResolvedValue(v1Health("1.17.7"));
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
        if (command === "netstat") return { stdout: netstatConnection(4096, undefined, 12345) };
        if (command === "powershell") return { stdout: "C:\\bin\\opencode.exe" };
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
    await expect(getRunningServer(4096, dependencies)).rejects.toThrow("OPENCODE_PASSWORD");
    expect(mocks.fetch.mock.calls.every(([, init]) => init?.headers === undefined)).toBe(true);
  });

  it("never sends a configured password to an unrecognized listener", async () => {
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

  it("authenticates only after identifying an OpenCode serve listener", async () => {
    vi.stubEnv("OPENCODE_PASSWORD", "test-only-password");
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
      if (command === "netstat") return { stdout: netstatConnection(4096, undefined, 12345) };
      if (command === "powershell") return { stdout: "C:\\bin\\opencode.exe" };
      if (command === "readlink" || command === "which")
        return { stdout: "/usr/local/bin/opencode" };
      if (command === "lsof" && args?.includes("-d"))
        return { stdout: "p12345\nftxt\nn/usr/local/bin/opencode" };
      return { stdout: `p12345\nu${process.geteuid?.()}\nf6\nn127.0.0.1:4096` };
    });

    await expect(getServerHealth(4096, dependencies)).resolves.toEqual({
      healthy: true,
      protocol: "v2",
      version: "2.5.1",
      port: 4096,
      listenerPid: 12345,
      authenticated: true,
      transport: expect.objectContaining({ fetch: expect.any(Function) }),
    });
    expect(mocks.fetch.mock.calls[1]?.[1]?.headers).toBeUndefined();
    expect(mocks.fetch.mock.calls[1]?.[1]?.signal).not.toBe(mocks.fetch.mock.calls[2]?.[1]?.signal);
    expect(mocks.fetch.mock.calls[2]?.[1]?.headers).toEqual({
      authorization: `Basic ${Buffer.from("opencode:test-only-password").toString("base64")}`,
    });
  });
});

// Command responses shared by startup and restart tests. The port may take
// several polls to release after SIGTERM.
function stubLifecycleCommands(version: string, child = fakeServeChild(22222), listenerPolls = 0) {
  let polls = 0;
  mocks.execa.mockImplementation((command, args) => {
    if (command === installed && args?.[0] === "serve") return child;
    if (command === installed && args?.[0] === "--version")
      return Promise.resolve({ stdout: version });
    if (command === "lsof" || command === "netstat") {
      const listening = ++polls <= listenerPolls;
      return Promise.resolve({
        stdout: !listening ? "" : command === "lsof" ? "11111\n" : netstatLine(4096, 11111),
      });
    }
    if (command === "readlink" || (command === "ps" && args?.includes("comm=")))
      return Promise.resolve({ stdout: "/usr/bin/opencode" });
    if (command === "cat")
      return Promise.resolve({ stdout: ["opencode", "serve", "--port", "4096", ""].join("\0") });
    if (command === "ps") return Promise.resolve({ stdout: "/usr/bin/opencode serve --port 4096" });
    if (command === "powershell") return Promise.resolve({ stdout: "opencode serve --port 4096" });
    return Promise.resolve({ stdout: "" });
  });
  return child;
}

describe("ensureServer", () => {
  it("does not launch a child while another process holds the PID lock", async () => {
    await pidFile.lock();
    const child = stubLifecycleCommands("1.19.6");
    mocks.fetch.mockRejectedValue(new Error("not listening"));
    const controller = new AbortController();
    const starting = ensureServer(4096, withListener(), controller.signal);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort(new Error("cancelled"));
    await expect(starting).rejects.toThrow("cancelled");
    expect(mocks.execa.mock.calls.some(([, args]) => args?.[0] === "serve")).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
    expect(pidFile.read()).toBeNull();
  });

  it("handles fast detached server exits through the health-check failure path", async () => {
    vi.useFakeTimers();
    const rejection = Promise.reject(new Error("serve failed"));
    rejection.catch(() => {});
    const child = fakeServeChild(12345, rejection);
    stubLifecycleCommands("1.17.7", child);
    mocks.fetch.mockRejectedValue(new Error("not running"));
    const result = expect(ensureServer(4096, dependencies)).rejects.toThrow(
      "Failed to start OpenCode server on port 4096",
    );
    await vi.runAllTimersAsync();
    await result;
    expect(child.unref).toHaveBeenCalled();
  });

  it("retains the PID if a failed child ignores shutdown", async () => {
    vi.useFakeTimers();
    const child = stubLifecycleCommands("1.19.6", fakeServeChild(22222, new Promise(() => {})));
    mocks.fetch.mockRejectedValueOnce(new Error("not listening")).mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({}),
    });
    const result = expect(ensureServer(4096, withListener())).rejects.toThrow(
      "verify or authenticate",
    );
    await vi.runAllTimersAsync();
    await result;
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(pidFile.read()).toBe("22222");
  });

  it.each(["cancelled", "verification failed"])(
    "handles a shared startup when %s",
    async (failure) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const cancelled = new Error("cancelled");
      const child = stubLifecycleCommands("1.19.6");
      mocks.fetch
        .mockRejectedValueOnce(new Error("not listening"))
        .mockResolvedValue(
          failure === "cancelled"
            ? v1Health("1.19.6")
            : { ok: false, status: 403, json: async () => ({}) },
        );
      const starting = ensureServer(4096, withListener(), controller.signal);
      if (failure === "cancelled") {
        await vi.advanceTimersByTimeAsync(0);
        expect(child.unref).toHaveBeenCalledOnce();
        await expect(getRunningServer(4096, withListener())).resolves.toMatchObject({
          healthy: true,
        });
        const sharing = ensureServer(4096, withListener());
        controller.abort(cancelled);
        await expect(starting).rejects.toBe(cancelled);
        await vi.runAllTimersAsync();
        await expect(sharing).resolves.toMatchObject({ healthy: true, listenerPid: 22222 });
        expect(child.kill).not.toHaveBeenCalled();
        expect(pidFile.read()).toBe("22222");
      } else {
        const result = expect(starting).rejects.toThrow("verify or authenticate");
        await vi.runAllTimersAsync();
        await result;
        expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
        expect(mocks.kill).not.toHaveBeenCalled();
        expect(pidFile.read()).toBeNull();
      }
    },
  );

  it.each([
    ["slow release", 35, false],
    ["already exited", 1, true],
    ["stale version", 1, false],
  ] as const)("restarts a listener after %s", async (scenario, polls, missing) => {
    vi.useFakeTimers();
    stubLifecycleCommands("1.17.7", undefined, polls);
    if (missing)
      mocks.kill.mockImplementation(() => {
        throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      });
    if (scenario === "stale version") {
      mocks.fetch
        .mockResolvedValueOnce(v1Health("1.15.13"))
        .mockRejectedValueOnce(new Error("starting"));
    } else {
      mocks.fetch.mockRejectedValueOnce(new Error("connection reset"));
    }
    mocks.fetch.mockResolvedValue(v1Health("1.17.7"));
    if (scenario === "slow release") {
      pidFile.write("11111");
      for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"])
        vi.stubEnv(key, "/author/.git");
    }
    const result = ensureServer(4096, withListener());
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({
      healthy: true,
      protocol: "v1",
      version: "1.17.7",
      listenerPid: 22222,
    });
    expect(mocks.kill).toHaveBeenCalledWith(11111, "SIGTERM");
    expect(mocks.execa).toHaveBeenCalledWith(
      installed,
      ["serve", "--port", "4096"],
      expect.objectContaining({ detached: true, extendEnv: false }),
    );
    if (scenario === "slow release") {
      expect(pidFile.read()).toBe("22222");
      const spawn = mocks.execa.mock.calls.find(
        ([command, args]) => command === installed && args?.[0] === "serve",
      );
      expect(spawn?.[2]?.env).toMatchObject({ PATH: process.env["PATH"] });
      for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"])
        expect(spawn?.[2]?.env).not.toHaveProperty(key);
    }
  });

  it("never stops or replaces an unverified process after a connection reset", async () => {
    mocks.fetch.mockRejectedValue(new Error("connection reset"));
    stubLifecycleCommands("1.17.7", undefined, Infinity);
    await expect(ensureServer(4096, dependencies)).rejects.toThrow(
      "Port 4096 is already in use by a non-OpenCode process.",
    );
    expect(mocks.execa.mock.calls.some(([, args]) => args?.[0] === "serve")).toBe(false);
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("does not start an unverified OpenCode version", async () => {
    mocks.fetch.mockRejectedValue(new Error("not running"));
    mocks.execa.mockResolvedValue({ stdout: "unknown" });
    await expect(ensureServer(4096, dependencies)).rejects.toThrow(
      "Could not determine the installed OpenCode version",
    );
    expect(mocks.execa.mock.calls.some(([, args]) => args?.[0] === "serve")).toBe(false);
  });

  it.each(["unhealthy", "stale"])("reports a failure to stop the %s listener", async (kind) => {
    stubLifecycleCommands("1.17.7", undefined, Infinity);
    if (kind === "unhealthy") mocks.fetch.mockRejectedValue(new Error("connection reset"));
    else mocks.fetch.mockResolvedValue(v1Health("1.15.13"));
    mocks.kill.mockImplementation(() => {
      throw new Error("operation not permitted");
    });
    await expect(ensureServer(4096, withListener())).rejects.toThrow(
      "Could not stop unhealthy OpenCode server on port 4096: operation not permitted",
    );
    expect(mocks.execa.mock.calls.some(([, args]) => args?.[0] === "serve")).toBe(false);
  });

  it.each(["1.17.7", "1.17.7-rc.1+build.7"])(
    "reuses a healthy server at matching version %s",
    async (version) => {
      mocks.fetch.mockResolvedValue(v1Health(version));
      stubLifecycleCommands(version);
      await expect(ensureServer(4096, withListener())).resolves.toMatchObject({
        healthy: true,
        protocol: "v1",
        version,
        listenerPid: 11111,
      });
      expect(mocks.execa).toHaveBeenCalledWith(
        installed,
        ["--version"],
        expect.objectContaining({ timeout: 5000, cancelSignal: expect.any(AbortSignal) }),
      );
      expect(mocks.execa.mock.calls.some(([, args]) => args?.[0] === "serve")).toBe(false);
    },
  );

  it.each(["unhealthy", "stale", "managed"])(
    "preserves the %s listener when cancelled during reinspection",
    async (kind) => {
      const controller = new AbortController();
      const reason = new Error("cancelled");
      mocks.fetch.mockResolvedValue({
        ok: true,
        json: async () => ({ healthy: kind !== "unhealthy", version: "1.15.13" }),
      });
      if (kind === "managed") pidFile.write("11111");
      stubLifecycleCommands("1.17.7", undefined, Infinity);
      const listener = withListener();
      const deps: ServerDependencies = {
        ...listener,
        execa: (command, args, options) => {
          if (
            mocks.fetch.mock.calls.length &&
            ((command === "lsof" && args?.includes("-Fpun")) || command === "powershell")
          ) {
            controller.abort(reason);
            return Promise.resolve({ stdout: "" });
          }
          return listener.execa(command, args, options);
        },
      };
      await expect(ensureServer(4096, deps, controller.signal)).rejects.toBe(reason);
      expect(mocks.kill).not.toHaveBeenCalledWith(11111, "SIGTERM");
    },
  );

  it("fails when a stale server does not release its port in time", async () => {
    vi.useFakeTimers();
    mocks.fetch.mockResolvedValue(v1Health("1.15.13"));
    stubLifecycleCommands("1.17.7", undefined, Infinity);
    pidFile.write("11111");
    const result = expect(ensureServer(4096, withListener())).rejects.toThrow(
      "OpenCode server on port 4096 did not stop within",
    );
    await vi.runAllTimersAsync();
    await result;
    expect(pidFile.read()).toBe("11111");
  });

  it("fails when a stale server cannot be located", async () => {
    mocks.fetch.mockResolvedValue(v1Health("1.15.13"));
    stubLifecycleCommands("1.17.7");
    await expect(ensureServer(4096, withListener())).rejects.toThrow(
      "Could not locate or stop stale OpenCode server on port 4096.",
    );
    expect(mocks.kill).not.toHaveBeenCalled();
  });
});

describe("stopServer", () => {
  beforeEach(() => {
    mocks.kill.mockImplementation((_pid, signal) => {
      if (signal === 0) throw Object.assign(new Error("process gone"), { code: "ESRCH" });
      return true;
    });
  });

  it.each([
    ["/bin/other", "serve", "ignore"],
    ["/bin/opencode serve", "--port", "ignore"],
    ["/bin/opencode", "web", "ignore"],
    ["/opt/opencode-2.5.1", "serve", "stop"],
    ["/opt/opencode-2.5.1", "serve", "retry"],
    ["/opt/opencode-2.5.1", "serve", "reaped"],
    ["/opt/opencode-2.5.1 (deleted)", "serve", "report"],
  ])("checks the Linux executable %s and subcommand %s for %s", async (image, first, outcome) => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    if (outcome !== "ignore") pidFile.write("11111");
    if (outcome === "retry") mocks.kill.mockReturnValue(true);
    const args = outcome === "ignore" ? ["/work/opencode serve"] : ["--port", "4096"];
    const outputs = new Map([
      ["which", "/usr/bin/opencode"],
      ["lsof", outcome === "ignore" ? "11111" : ""],
      ["readlink", image],
      ["cat", ["opencode", first, ...args, ""].join("\0")],
    ]);
    mocks.execa.mockImplementation(async (tool) => {
      if (
        tool === "which" &&
        (image === "/bin/other" || outcome === "retry" || outcome === "reaped")
      )
        throw Object.assign(new Error("not installed"), { exitCode: 1 });
      return { stdout: outputs.get(tool) ?? "" };
    });
    const stopping = stopServer(4096, {
      ...dependencies,
      realpath: async (file) => (file === "/usr/bin/opencode" ? "/opt/opencode-2.5.1" : file),
    });
    if (outcome === "report") {
      await expect(stopping).rejects.toThrow(/11111.*deleted executable/);
      expect(pidFile.read()).toBe("11111");
    } else {
      await expect(stopping).resolves.toBe(outcome === "stop");
      expect(pidFile.read()).toBe(outcome === "retry" ? "11111" : null);
    }
    if (outcome === "stop") {
      expect(mocks.kill.mock.calls).toEqual([
        [11111, "SIGTERM"],
        [11111, 0],
      ]);
    } else if (outcome === "retry" || outcome === "reaped") {
      expect(mocks.kill).toHaveBeenCalledExactlyOnceWith(11111, 0);
    } else expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("stops the actual listener when a recorded PID belongs to a deleted image", async () => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    pidFile.write("22222");
    let listening = true;
    mocks.execa.mockImplementation(async (tool, args) => {
      if (tool === "lsof") return { stdout: listening ? "11111" : "" };
      if (tool === "readlink")
        return {
          stdout: args?.[0]?.includes("/22222/") ? "/bin/other (deleted)" : "/bin/opencode",
        };
      return { stdout: ["opencode", "serve", "--port", "4096", ""].join("\0") };
    });
    mocks.kill.mockImplementation(() => {
      listening = false;
      return true;
    });
    await expect(stopServer(4096, dependencies)).resolves.toBe(true);
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith(11111, "SIGTERM");
    expect(pidFile.read()).toBe("22222");
  });

  it("leaves a managed server on the previous port running", async () => {
    pidFile.write("11111");
    stubLifecycleCommands("1.19.6");
    await expect(stopServer(40960, dependencies)).resolves.toBe(false);
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(pidFile.read()).toBe("11111");
  });

  it.each(["11111", "22222"])("rechecks PID %s published during a port-based stop", async (pid) => {
    stubLifecycleCommands("1.19.6", undefined, 1);
    mocks.kill.mockImplementation(() => {
      pidFile.write(pid);
      return true;
    });
    await expect(stopServer(4096, dependencies)).resolves.toBe(true);
    expect(mocks.kill).toHaveBeenCalledExactlyOnceWith(11111, "SIGTERM");
    expect(pidFile.read()).toBe(pid === "11111" ? null : pid);
  });

  it.each(["11111", "22222", "cancel"])(
    "rechecks the PID and cancellation after a concurrent publication: %s",
    async (pid) => {
      pidFile.write("11111");
      await pidFile.lock();
      stubLifecycleCommands("1.19.6");
      const controller = new AbortController();
      const stopping = stopServer(4096, dependencies, controller.signal);
      await new Promise((resolve) => setImmediate(resolve));
      expect(mocks.kill).toHaveBeenCalledWith(11111, "SIGTERM");
      expect(pidFile.read()).toBe("11111");
      if (pid === "cancel") {
        controller.abort();
        pidFile.unlock();
        await expect(stopping).rejects.toBe(controller.signal.reason);
        expect(pidFile.read()).toBe("11111");
        return;
      }
      pidFile.write(pid);
      pidFile.unlock();
      await expect(stopping).resolves.toBe(true);
      expect(pidFile.read()).toBe(pid === "11111" ? null : pid);
    },
  );

  it.each(["inspection", "termination", "port fallback"])(
    "tolerates a process exiting during %s",
    async (phase) => {
      const managed = phase !== "port fallback";
      if (managed) pidFile.write("11111");
      stubLifecycleCommands("1.19.6", undefined, managed ? 0 : 1);
      if (phase === "inspection")
        mocks.execa
          .mockResolvedValueOnce({ stdout: "" })
          .mockRejectedValueOnce(new Error("process gone"));
      mocks.kill.mockImplementation((_pid, signal) => {
        if (mocks.execa.mock.calls.length || signal === "SIGTERM")
          throw Object.assign(new Error("process gone"), { code: "ESRCH" });
        return true;
      });
      await expect(stopServer(4096, dependencies)).resolves.toBe(false);
      expect(pidFile.read()).toBeNull();
    },
  );

  it.each(["win32", "darwin"])("reports failed %s listener discovery", async (platform) => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    mocks.execa.mockRejectedValue(new Error("tool unavailable"));
    await expect(stopServer(4096, dependencies)).rejects.toThrow(/netstat|lsof/);
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it.each(["exited", "timeout", "cancelled", "denied"])(
    "keeps the recorded PID until process exit is confirmed: %s",
    async (outcome) => {
      vi.useFakeTimers();
      pidFile.write("11111");
      stubLifecycleCommands("1.19.6");
      const controller = new AbortController();
      const reason = new Error("cancelled");
      let checks = 0;
      mocks.kill.mockImplementation((_pid, signal) => {
        if (signal !== 0) return true;
        checks++;
        if (outcome === "denied")
          throw Object.assign(new Error("access denied"), { code: "EPERM" });
        if (outcome === "cancelled") queueMicrotask(() => controller.abort(reason));
        if (outcome === "exited" && checks > 2)
          throw Object.assign(new Error("process gone"), { code: "ESRCH" });
        return true;
      });
      const stopping = stopServer(4096, dependencies, controller.signal);
      const result =
        outcome === "exited"
          ? expect(stopping).resolves.toBe(true)
          : outcome === "cancelled"
            ? expect(stopping).rejects.toBe(reason)
            : expect(stopping).rejects.toThrow(
                outcome === "denied" ? "access denied" : /did not stop within/,
              );
      await vi.runAllTimersAsync();
      await result;
      expect(mocks.kill).toHaveBeenCalledWith(11111, "SIGTERM");
      expect(pidFile.read()).toBe(outcome === "exited" ? null : "11111");
    },
  );

  it("reports a stuck PID lock after the server stops", async () => {
    vi.useFakeTimers();
    pidFile.write("44444");
    await pidFile.lock();
    stubLifecycleCommands("1.19.6");
    const result = expect(stopServer(4096, dependencies)).rejects.toThrow(
      /Another OpenCode server command/,
    );
    await vi.runAllTimersAsync();
    await result;
    expect(mocks.kill).toHaveBeenCalledWith(44444, "SIGTERM");
    expect(pidFile.read()).toBe("44444");
  });
});

describe("Windows listener discovery", () => {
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
      if (command === "powershell") {
        return Promise.resolve({ stdout: "opencode serve --port 4096" });
      }
      return Promise.resolve({ stdout: "" });
    });
  }

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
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

describe("process inspection", () => {
  it.each([
    ["win32", "netstat"],
    ["win32", "powershell"],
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

  it.each(["cancelled", "failed", "empty"])(
    "retains the managed PID file when inspection returns %s",
    async (outcome) => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      const controller = new AbortController();
      const reason = new Error("cancelled");
      pidFile.write("11111");
      mocks.execa.mockImplementation(async (command) => {
        if (command === "netstat") return { stdout: "" };
        if (outcome === "empty") return { stdout: "" };
        if (outcome === "cancelled") controller.abort(reason);
        throw new Error("inspection failed");
      });

      const result = stopServer(4096, dependencies, controller.signal);
      if (outcome === "cancelled") await expect(result).rejects.toBe(reason);
      else await expect(result).rejects.toThrow(/could not inspect.*11111/i);
      if (outcome === "cancelled") expect(mocks.kill).not.toHaveBeenCalled();
      else expect(mocks.kill).toHaveBeenCalledExactlyOnceWith(11111, 0);
      expect(pidFile.read()).toBe("11111");
      expect(mocks.execa.mock.calls.map(([command]) => command)).toEqual(["netstat", "powershell"]);
    },
  );
});
