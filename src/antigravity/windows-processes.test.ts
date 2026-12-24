import { execa } from "execa";
import { expect, it } from "vitest";
import { windowsSystemTool } from "../opencode/windows-tools.js";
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

      // Node's clock can run a tick behind, which dates the exit before the command's last child.
      await expect(check(created - 200, created - 190, created - 15)).resolves.toBe(true);
      await child;
    } finally {
      child.kill();
    }
  },
  60_000,
);
