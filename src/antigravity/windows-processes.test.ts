import { execa, execaSync } from "execa";
import { expect, it } from "vitest";
import { windowsSystemTool } from "../opencode/windows-tools.js";
import { holdExitedPid, stopWindowsDescendants } from "./windows-processes.js";

it.runIf(process.platform === "win32")(
  "stops only processes that certainly belong to the command",
  async () => {
    const child = execa(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      detached: true,
      reject: false,
    });
    try {
      const { stdout } = await execa(windowsSystemTool("powershell"), [
        "-NoProfile",
        "-Command",
        `([DateTimeOffset](Get-Process -Id ${child.pid}).StartTime).ToUnixTimeMilliseconds()`,
      ]);
      const created = Number(stdout);
      const check = (launchedAt: number, startedAt: number, exitedAt: number) =>
        stopWindowsDescendants({ pid: process.pid, launchedAt, startedAt, exitedAt });

      await expect(check(created + 100, created + 110, created + 200)).resolves.toBe(false);
      await expect(check(created - 200, created - 190, created - 100)).resolves.toBe(false);
      // An earlier process with the same PID could have started it before the command replaced it.
      await expect(check(created - 5, created + 5, created + 200)).rejects.toThrow(
        "Could not confirm",
      );
      expect(child.exitCode ?? child.signalCode).toBeNull();

      await expect(check(created - 60, created - 50, created + 5)).resolves.toBe(true);
      await child;
    } finally {
      child.kill();
    }
  },
  60_000,
);

it.runIf(process.platform === "win32")(
  "keeps an exited command's PID from being reused",
  async () => {
    const child = execa(process.execPath, ["-e", "0"], { stdio: "ignore" });
    const held = await new Promise((resolve) => {
      child.once("exit", () => {
        holdExitedPid();
        // Windows opens an exited process only while someone still holds a handle to it.
        const { stdout } = execaSync(windowsSystemTool("powershell"), [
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
