import fs, { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { execa } from "execa";
import { antigravityTemporaryRoot } from "../test/helpers.js";
import {
  antigravityEnvironment,
  getAntigravityExecutable,
  getInstalledAntigravityVersion,
  removeAntigravityWorkspace,
  runCommand,
} from "./runtime.js";
import * as windowsProcesses from "./windows-processes.js";

// Each command on Windows also starts PowerShell to look for leftover processes.
// The first start can take many seconds on a busy machine.
if (process.platform === "win32") vi.setConfig({ testTimeout: 60_000 });

describe("streamed Antigravity commands", () => {
  const run = (script: string, onLine: (line: string) => Promise<void>) =>
    runCommand(
      { executable: process.execPath },
      ["-e", script],
      process.cwd(),
      antigravityEnvironment(),
      AbortSignal.timeout(process.platform === "win32" ? 40_000 : 5_000),
      undefined,
      onLine,
    );

  it("delivers complete UTF-8 lines across chunks and accepts an unterminated last line", async () => {
    const lines: string[] = [];
    const result = await run(
      `process.stdout.write(Buffer.from([0xf0, 0x9f]));
       setTimeout(() => {
         process.stdout.write(Buffer.from([0x90, 0xa5, 13, 10, 10]));
         process.stdout.write("last");
       }, 20);`,
      async (line) => {
        lines.push(line);
      },
    );
    expect(result.failed).toBe(false);
    expect(lines).toEqual(["🐥", "last"]);
    expect(result.stdout).toBe("");
  });

  it("bounds output even when the child never terminates a line", async () => {
    await expect(
      run(
        "process.stdout.write(Buffer.alloc(8_000_001, 120)); setInterval(() => {}, 1000);",
        async () => {
          throw new Error("Unexpected line.");
        },
      ),
    ).rejects.toThrow("streamed output limit");
  });

  // Windows stops a Node process's attached children when it exits, so these tests detach them.
  it("stops the command's children and their children when it is cancelled", async () => {
    const detached = process.platform === "win32";
    const idle = "setInterval(() => {}, 1000)";
    const child = `const { pid } = require("node:child_process").spawn(process.execPath,
        ["-e", ${JSON.stringify(idle)}], { stdio: "ignore", detached: ${detached} });
      console.log(process.pid, pid);
      ${idle}`;
    const controller = new AbortController();
    const reason = new Error("cancelled");
    let pids: number[] = [];
    await expect(
      runCommand(
        { executable: process.execPath },
        [
          "-e",
          `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}],
             { stdio: ["ignore", "inherit", "ignore"], detached: ${detached} });
           ${idle}`,
        ],
        process.cwd(),
        antigravityEnvironment(),
        controller.signal,
        undefined,
        async (line) => {
          pids = line.split(" ").map(Number);
          controller.abort(reason);
        },
      ),
    ).rejects.toBe(reason);
    expect(pids).toHaveLength(2);
    expect(pids.filter(isRunning)).toEqual([]);
  }, 30_000);

  it("stops processes that a child starts while it is being stopped", async () => {
    const detached = process.platform === "win32";
    const directory = await mkdtemp(join(tmpdir(), "agy-runtime-test-"));
    const log = join(directory, "pids");
    const child = `const { appendFileSync } = require("node:fs");
      const { spawn } = require("node:child_process");
      let ready = false;
      setInterval(() => {
        const { pid } = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
          { stdio: "ignore", detached: ${detached} });
        appendFileSync(${JSON.stringify(log)}, pid + "\\n");
        if (!ready) console.log("ready");
        ready = true;
      }, 150);`;
    const controller = new AbortController();
    const reason = new Error("cancelled");
    try {
      await expect(
        runCommand(
          { executable: process.execPath },
          [
            "-e",
            `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}],
               { stdio: ["ignore", "inherit", "ignore"], detached: ${detached} });
             setInterval(() => {}, 1000);`,
          ],
          process.cwd(),
          antigravityEnvironment(),
          controller.signal,
          undefined,
          async () => controller.abort(reason),
        ),
      ).rejects.toBe(reason);
      const pids = (await readFile(log, "utf8")).trim().split("\n").map(Number);
      expect(pids.length).toBeGreaterThan(0);
      // Windows can take a moment to finish removing a stopped process. A missed one stays.
      await vi.waitFor(() => expect(pids.filter(isRunning)).toEqual([]), { timeout: 5_000 });
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 30_000);

  it.runIf(process.platform === "win32")(
    "reports a leftover process that holds the output open without waiting for the limit",
    async () => {
      const script = `require("node:child_process").spawn(process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref();`;
      // Node's clock can run behind the one that Windows uses for process creation times.
      const { now } = Date;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now() - 1_000);
      const cleanup = vi.spyOn(windowsProcesses, "stopWindowsDescendants");
      try {
        const command = runCommand(
          { executable: process.execPath },
          ["-e", script],
          process.cwd(),
          antigravityEnvironment(),
          AbortSignal.timeout(40_000),
          undefined,
          async () => undefined,
        );
        await expect(command).rejects.toThrow("left running descendants after exit");
      } finally {
        clock.mockRestore();
        // Says whether cleanup missed the process if this fails.
        expect(await cleanup.mock.results[0]?.value).toBe(true);
        cleanup.mockRestore();
      }
    },
    60_000,
  );

  it.runIf(process.platform === "win32")(
    "reports a failed cleanup while a leftover process still holds the output open",
    async () => {
      const failure = new Error("synthetic cleanup failure");
      const spy = vi.spyOn(windowsProcesses, "stopWindowsDescendants").mockRejectedValue(failure);
      const script = `const child = require("node:child_process").spawn(process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { stdio: ["ignore", "inherit", "inherit"], detached: true });
        child.unref();
        require("node:fs").writeFileSync(process.argv[1], String(child.pid));`;
      const directory = await mkdtemp(join(tmpdir(), "agy-runtime-test-"));
      try {
        for (const onLine of [undefined, async () => undefined]) {
          const log = join(directory, "pid");
          await expect(
            runCommand(
              { executable: process.execPath },
              ["-e", script, log],
              process.cwd(),
              antigravityEnvironment(),
              AbortSignal.timeout(8_000),
              undefined,
              onLine,
            ),
          ).rejects.toMatchObject({ message: failure.message, errors: [failure] });
          process.kill(Number(await readFile(log, "utf8")));
        }
      } finally {
        spy.mockRestore();
        await rm(directory, { recursive: true, force: true, maxRetries: 5 });
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "limits the wait when it is cancelled while checking for leftover processes",
    async () => {
      const controller = new AbortController();
      const spy = vi.spyOn(windowsProcesses, "stopWindowsDescendants").mockImplementation(() => {
        setTimeout(() => controller.abort(new Error("cancelled")), 500);
        return new Promise(() => {});
      });
      try {
        await expect(
          runCommand(
            { executable: process.execPath },
            ["-e", "0"],
            process.cwd(),
            antigravityEnvironment(),
            controller.signal,
          ),
        ).rejects.toThrow(/^cancelled Cleanup failed: Could not confirm/);
      } finally {
        spy.mockRestore();
      }
    },
    20_000,
  );

  it("aborts when a descendant keeps stdout open after the command exits", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    let timer: NodeJS.Timeout | undefined;
    try {
      await expect(
        runCommand(
          { executable: process.execPath },
          [
            "-e",
            `(async () => {
              const { execa } = await import("execa");
              const child = execa(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
                stdio: ["ignore", "inherit", "ignore"], cleanup: false, reject: false,
                detached: process.platform === "win32",
              });
              void child.catch(() => {});
              child.unref();
              console.log("ready");
            })();`,
          ],
          process.cwd(),
          antigravityEnvironment(),
          AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]),
          undefined,
          async (line) => {
            if (line === "ready") timer = setTimeout(() => controller.abort(reason), 150);
          },
        ),
      ).rejects.toBe(reason);
    } finally {
      clearTimeout(timer);
      controller.abort(reason);
    }
  });
});

it("reports a version check that leaves its workspace or a process behind", async () => {
  const root = await mkdtemp(join(antigravityTemporaryRoot(), "agy-version-test-"));
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, root);
  vi.stubEnv("DIFFOWL_ANTIGRAVITY_EXECUTABLE", process.execPath);
  const removalError = new Error("synthetic removal failure");
  const remove = vi.spyOn(fs, "rm").mockRejectedValue(removalError);
  syncBuiltinESMExports();
  try {
    await expect(getInstalledAntigravityVersion()).rejects.toBe(removalError);
    if (process.platform === "win32") {
      const cleanup = new Error("synthetic cleanup failure");
      const stop = vi.spyOn(windowsProcesses, "stopWindowsDescendants").mockRejectedValue(cleanup);
      await expect(getInstalledAntigravityVersion()).rejects.toMatchObject({
        cleanupMessage: `${cleanup.message} ${removalError.message}`,
      });
      stop.mockRestore();
    }
  } finally {
    remove.mockRestore();
    syncBuiltinESMExports();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

it.runIf(process.platform === "win32")("starts only the native executable on Windows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agy-shim-test-"));
  try {
    await writeFile(join(directory, "agy.cmd"), "@echo shim\r\n");
    const env = antigravityEnvironment({ PATH: directory });
    const { signal } = new AbortController();
    await expect(runCommand(undefined, ["login"], directory, env, signal)).rejects.toThrow(
      "executable was not found",
    );
    await copyFile(process.execPath, join(directory, "agy.exe"));
    const rooted = antigravityEnvironment({ PATH: directory.slice(2) });
    await expect(runCommand(undefined, ["login"], directory, rooted, signal)).rejects.toThrow(
      "executable was not found",
    );
    const version = await runCommand(undefined, ["--version"], directory, env, signal);
    expect(version.stdout).toBe(process.version);
    vi.stubEnv(
      "DIFFOWL_ANTIGRAVITY_EXECUTABLE",
      relative(process.cwd(), join(directory, "agy.exe")),
    );
    const override = await runCommand(undefined, ["--version"], directory, env, signal);
    expect(override.stdout).toBe(process.version);
    expect(() =>
      getAntigravityExecutable({ DIFFOWL_ANTIGRAVITY_EXECUTABLE: join(directory, "agy.cmd") }),
    ).toThrow("native agy.exe");
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

it.runIf(process.platform === "win32")("passes on Windows variables whatever their case", () => {
  vi.stubEnv("PATH", undefined);
  vi.stubEnv("Path", "C:\\synthetic");
  vi.stubEnv("windir", "C:\\Windows");
  try {
    expect(antigravityEnvironment()).toMatchObject({
      PATH: "C:\\synthetic",
      WINDIR: "C:\\Windows",
    });
    expect(antigravityEnvironment({ Path: "C:\\override" })["PATH"]).toBe("C:\\override");
  } finally {
    vi.unstubAllEnvs();
  }
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.runIf(process.platform === "win32")("a workspace that another process is using", () => {
  // Windows does not remove a directory while a process runs in it.
  const occupy = async (script: string) => {
    const directory = await mkdtemp(join(tmpdir(), "agy-lock-test-"));
    const cwd = join(directory, ".agents", "agents");
    await mkdir(cwd, { recursive: true });
    const user = execa(process.execPath, ["-e", `console.log("ready"); ${script}`], {
      cwd,
      reject: false,
    });
    await new Promise((resolve) => user.stdout.once("data", resolve));
    return { directory, user };
  };

  it("is removed once that process stops", async () => {
    const { directory, user } = await occupy("setTimeout(() => {}, 2_000)");
    try {
      await removeAntigravityWorkspace(directory);
      await expect(readdir(directory)).rejects.toThrow("ENOENT");
    } finally {
      await user;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("is reported in time to finish a cancelled review", async () => {
    const { directory, user } = await occupy("setInterval(() => {}, 1_000)");
    try {
      const started = performance.now();
      await expect(removeAntigravityWorkspace(directory)).rejects.toThrow(directory);
      expect(performance.now() - started).toBeLessThan(10_000);
    } finally {
      user.kill();
      await user;
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it("reports a workspace that can never be removed without waiting", async () => {
  const started = performance.now();
  await expect(removeAntigravityWorkspace("invalid\0path")).rejects.toThrow("null bytes");
  expect(performance.now() - started).toBeLessThan(2_000);
});
