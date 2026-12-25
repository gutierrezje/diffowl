import fs, { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { execa } from "execa";
import { reportUnreapedGroup } from "../test/helpers.js";
import {
  antigravityEnvironment,
  getAntigravityExecutable,
  getInstalledAntigravityVersion,
  removeAntigravityWorkspace,
  runCommand,
} from "./runtime.js";
import { LAUNCH_FAILED_EXIT_CODE, launcherError, windowsJobCommand } from "./windows-job.js";

// Each command on Windows runs under a PowerShell launcher.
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
    // Windows can take a moment to finish removing a stopped process.
    await vi.waitFor(() => expect(pids.filter(isRunning)).toEqual([]), { timeout: 5_000 });
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "reports the cancellation when the stopped processes are not reaped yet",
    async () => {
      reportUnreapedGroup();
      const controller = new AbortController();
      const reason = new Error("cancelled");
      await expect(
        runCommand(
          { executable: process.execPath },
          ["-e", 'console.log("ready"); setInterval(() => {}, 1000)'],
          process.cwd(),
          antigravityEnvironment(),
          controller.signal,
          undefined,
          async () => controller.abort(reason),
        ),
      ).rejects.toBe(reason);
    },
  );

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

  // On other systems the output stays open until the review is cancelled.
  it.runIf(process.platform === "win32")(
    "stops and reports a helper that holds the output open after its own parent exited",
    async () => {
      const start = (script: string) => `const child = require("node:child_process").spawn(
        process.execPath, ["-e", ${JSON.stringify(script)}],
        { stdio: ["ignore", "inherit", "ignore"], detached: true });`;
      const helper = "console.log(process.pid); setInterval(() => {}, 1000)";
      const middle = `${start(helper)} child.unref();`;
      let pid = 0;
      await expect(
        run(
          `${start(middle)} child.on("exit", () => setTimeout(() => process.exit(), 500));`,
          async (line) => {
            pid = Number(line);
          },
        ),
      ).rejects.toThrow("left running descendants after exit");
      expect(pid).toBeGreaterThan(0);
      await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5_000 });
    },
  );

  // On Windows the job stops such a descendant, which the test above covers.
  it.skipIf(process.platform === "win32")(
    "aborts when a descendant keeps stdout open after the command exits",
    async () => {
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
    },
  );
});

it("identifies a version check that timed out", async () => {
  const root = await mkdtemp(join(tmpdir(), "agy-timeout-test-"));
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, root);
  vi.stubEnv("DIFFOWL_ANTIGRAVITY_EXECUTABLE", process.execPath);
  const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort());
  try {
    await expect(getInstalledAntigravityVersion()).rejects.toThrow("agy --version timed out");
    expect(await readdir(root)).toEqual([]);
  } finally {
    deadline.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("reports a version check that leaves its workspace behind", async () => {
  const root = await mkdtemp(join(tmpdir(), "agy-version-test-"));
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, root);
  vi.stubEnv("DIFFOWL_ANTIGRAVITY_EXECUTABLE", process.execPath);
  const removalError = new Error("synthetic removal failure");
  const remove = vi.spyOn(fs, "rm").mockRejectedValue(removalError);
  syncBuiltinESMExports();
  try {
    await expect(getInstalledAntigravityVersion()).rejects.toBe(removalError);
  } finally {
    remove.mockRestore();
    syncBuiltinESMExports();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

describe("a command", () => {
  const cwd = import.meta.dirname;
  const execute = (executable: string, args: string[], env: NodeJS.ProcessEnv, input?: string) =>
    runCommand({ executable }, args, cwd, env, AbortSignal.timeout(40_000), input);

  it("gets its exact arguments, input, environment and directory, and returns its exit code", async () => {
    const args = [
      "",
      "a b",
      'q"q',
      "end\\",
      "end \\",
      'b\\"x',
      "é🐥",
      "$env:PATH `n 'x'",
      "%PATH%",
      "a\nb",
    ];
    const input = "é\r\n🐥\0".repeat(100_000);
    const env = antigravityEnvironment();
    vi.stubEnv("DIFFOWL_JOB_ENV_HTTPS_PROXY", "synthetic");
    onTestFinished(() => void vi.unstubAllEnvs());
    const result = await execute(
      process.execPath,
      [
        "-e",
        `const input = require("node:fs").readFileSync(0, "utf8");
         console.log(JSON.stringify({ args: process.argv.slice(1), input, env: process.env, cwd: process.cwd() }));
         process.exitCode = 7;`,
        "--",
        ...args,
      ],
      env,
      input,
    );
    expect(result).toMatchObject({ failed: true, exitCode: 7 });
    const seen = JSON.parse(result.stdout);
    expect(seen.args).toEqual(args);
    expect(seen.input === input).toBe(true);
    expect(seen.env).toMatchObject(env);
    expect(seen.cwd).toBe(cwd);
    // PowerShell adds this to its own environment.
    expect(seen.env).not.toHaveProperty("PSModulePath");
    expect(seen.env).not.toHaveProperty("HTTPS_PROXY");
  });

  it.runIf(process.platform === "win32")("says why Windows could not start it", async () => {
    const missing = { executable: join(tmpdir(), "missing", "agy.exe") };
    const signal = AbortSignal.timeout(40_000);
    for (const onLine of [undefined, async () => undefined])
      await expect(
        runCommand(missing, [], cwd, antigravityEnvironment(), signal, undefined, onLine),
      ).rejects.toThrow(
        /^Could not run Antigravity in a Windows job\. (?!DIFFOWL|The launcher gave)\S/,
      );
  });

  it.runIf(process.platform === "win32")(
    "reports the Add-Type error in Constrained Language mode",
    async () => {
      const launch = windowsJobCommand({
        executable: process.execPath,
        args: ["--version"],
        cwd,
        env: {},
      });
      // Ask this PowerShell for the policy message in its own language.
      const script = `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'
try { Add-Type -TypeDefinition 'public class Probe {}' -ErrorAction Stop }
catch { Write-Output $_.Exception.Message }
${launch.args.at(-1)}`;
      const result = await execa(launch.executable, [...launch.args.slice(0, -1), script], {
        cwd: launch.cwd,
        env: launch.env,
        extendEnv: false,
        reject: false,
      });
      expect(result.exitCode).toBe(LAUNCH_FAILED_EXIT_CODE);
      expect(result.stdout).not.toBe("");
      expect(launcherError(result.stderr)).toBe(result.stdout);
    },
  );

  it("reports only the launcher's part of the error output", () => {
    expect(launcherError("DIFFOWL_JOB_ERROR:agy textDIFFOWL_JOB_ERROR:Access is denied\r\n")).toBe(
      "Access is denied",
    );
    expect(launcherError("only agy text")).not.toContain("agy text");
  });

  it.runIf(process.platform === "win32")(
    "replaces inherited launcher variables regardless of case",
    () => {
      onTestFinished(() => void vi.unstubAllEnvs());
      vi.stubEnv("PSMODULEANALYSISCACHEPATH", "inherited");
      vi.stubEnv("diffowl_job_file", "inherited");
      vi.stubEnv("Diffowl_Job_ARGUMENTS", "inherited");
      vi.stubEnv("DIFFOWL_job_directory", "inherited");
      vi.stubEnv("diffowl_JOB_env_PATH", "inherited");
      const launch = windowsJobCommand({
        executable: process.execPath,
        args: ["--version"],
        cwd,
        env: { PATH: "child" },
      });
      const controls = Object.entries(launch.env).filter(([key]) =>
        /^(?:DIFFOWL_JOB_|PSModuleAnalysisCachePath$)/i.test(key),
      );
      expect(Object.fromEntries(controls)).toEqual({
        DIFFOWL_JOB_FILE: process.execPath,
        DIFFOWL_JOB_ARGUMENTS: "--version",
        DIFFOWL_JOB_DIRECTORY: cwd,
        DIFFOWL_JOB_ENV_PATH: "child",
        PSModuleAnalysisCachePath: "NUL",
      });
    },
  );

  // PowerShell can write its caches to its own directory, and a review rejects any new file.
  it.runIf(process.platform === "win32")("does not run the launcher in the workspace", () => {
    const launch = windowsJobCommand({ executable: "agy.exe", args: [], cwd, env: {} });
    expect(relative(cwd, launch.cwd)).toMatch(/^\.\.|^\w:/);
  });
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
    vi.stubEnv("DIFFOWL_ANTIGRAVITY_EXECUTABLE", ".\\agy.exe");
    await expect(runCommand(undefined, ["login"], directory, env, signal)).rejects.toThrow(
      "must be the full path",
    );
    vi.stubEnv("DIFFOWL_ANTIGRAVITY_EXECUTABLE", join(directory, "agy.exe"));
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

it("does not pass on the other names Windows has for the user's profile", () => {
  vi.stubEnv("HOMEDRIVE", "C:");
  vi.stubEnv("HOMEPATH", "\\Users\\someone");
  try {
    const environment = antigravityEnvironment();
    expect(environment).not.toHaveProperty("HOMEDRIVE");
    expect(environment).not.toHaveProperty("HOMEPATH");
  } finally {
    vi.unstubAllEnvs();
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
