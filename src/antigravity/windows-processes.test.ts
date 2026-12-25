import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { execa, execaSync } from "execa";
import { describe, expect, it, vi } from "vitest";
import * as windowsTools from "../opencode/windows-tools.js";
import { stopWindowsDescendants } from "./windows-processes.js";

it.runIf(process.platform === "win32")(
  "stops only processes that certainly belong to the command",
  async () => {
    const child = execa(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      detached: true,
      reject: false,
    });
    try {
      const { stdout } = await execa(windowsTools.windowsSystemTool("powershell"), [
        "-NoProfile",
        "-Command",
        `([DateTimeOffset](Get-Process -Id ${child.pid}).StartTime).ToUnixTimeMilliseconds()`,
      ]);
      const created = Number(stdout);
      const check = (launchedAt: number, startedAt: number) =>
        stopWindowsDescendants({ pid: process.pid, launchedAt, startedAt });

      // Neither an older process nor one created after the check began belongs to the command.
      const checked = check(created + 100, created + 110);
      // Windows may record both with the same time if they start together.
      await delay(50);
      const newer = execa(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
        reject: false,
      });
      try {
        await expect(checked).resolves.toBe(false);
        expect(newer.exitCode ?? newer.signalCode).toBeNull();
      } finally {
        newer.kill();
        await newer;
      }
      // An earlier process with the same PID could have started it before the command replaced it.
      await expect(check(created - 5, created + 5)).rejects.toThrow(`node.exe (${child.pid})`);
      expect(child.exitCode ?? child.signalCode).toBeNull();

      await expect(check(created - 60, created - 50)).resolves.toBe(true);
      await child;
    } finally {
      child.kill();
    }
  },
  60_000,
);

it.runIf(process.platform === "win32")(
  "can rely on Node to hold the PID during the exit event",
  async () => {
    const child = execa(process.execPath, ["-e", "0"], { stdio: "ignore" });
    const held = await new Promise((resolve) => {
      child.once("exit", () => {
        // Windows opens an exited process only while someone still holds a handle to it.
        const { stdout } = execaSync(windowsTools.windowsSystemTool("powershell"), [
          "-NoProfile",
          "-Command",
          `Add-Type -Namespace Win -Name Api -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);'
        [Win.Api]::OpenProcess(0x1000, $false, ${child.pid}) -ne [IntPtr]::Zero`,
        ]);
        resolve(stdout);
      });
    });
    expect(held).toBe("True");
  },
  30_000,
);

it.runIf(process.platform === "win32")("says why PowerShell failed", async () => {
  // Node rejects PowerShell's options, as a broken PowerShell would fail with its own message.
  const tool = vi.spyOn(windowsTools, "windowsSystemTool").mockReturnValue(process.execPath);
  try {
    const now = Date.now();
    await expect(
      stopWindowsDescendants({ pid: process.pid, launchedAt: now, startedAt: now }),
    ).rejects.toThrow(/Could not confirm.* PowerShell failed\. .*bad option/);
  } finally {
    tool.mockRestore();
  }
});

const helper = `require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)`;

describe.runIf(process.platform === "win32")("console hosts", () => {
  it.each(["a helper named like one", "a helper started by the real one"])(
    "stops %s",
    async (kind) => {
      const directory = await mkdtemp(join(tmpdir(), "agy-conhost-test-"));
      const log = join(directory, "pid");
      const copy = join(directory, "conhost.exe");
      await copyFile(process.execPath, copy);
      const system = join(process.env["SystemRoot"] ?? "", "System32", "conhost.exe");
      const command: [string, ...string[]] =
        kind === "a helper named like one"
          ? [copy, "-e", helper, log]
          : [system, "--headless", process.execPath, "-e", helper, log, "--server", "0x1"];
      const [file, ...args] = command;
      const startedAt = Date.now() - 100;
      // The real console host exits as soon as its input ends.
      const host = execa(file, args, { stdio: "pipe", reject: false });
      let pid: number | undefined;
      try {
        pid = await vi.waitFor(async () => {
          const text = await readFile(log, "utf8");
          expect(text).not.toBe("");
          return Number(text);
        }, 15_000);
        await expect(
          stopWindowsDescendants({
            pid: process.pid,
            launchedAt: startedAt,
            startedAt,
          }),
        ).resolves.toBe(true);
        expect(isRunning(pid)).toBe(false);
      } finally {
        if (pid !== undefined && isRunning(pid)) process.kill(pid);
        host.kill();
        await host;
        await rm(directory, { recursive: true, force: true, maxRetries: 10 });
      }
    },
    60_000,
  );
});

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
