import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { processGroupExists, stopProcessTree } from "./process-tree.js";

describe.skipIf(process.platform === "win32")("stopProcessTree", () => {
  it("waits until a stopped group has been reaped", async () => {
    const group = await startGroup(1_000);
    await stopProcessTree(group);
    expect(processGroupExists(group)).toBe(false);
  });

  it("fails when the group is still there at the deadline", async () => {
    const group = await startGroup(60_000);
    await expect(stopProcessTree(group, 200)).rejects.toThrow("Could not confirm");
    expect(processGroupExists(group)).toBe(true);
  });

  it("fails with the reason when a running group cannot be signalled", async () => {
    const group = await startGroup(0);
    const refusal = Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw refusal;
    });
    onTestFinished(() => void vi.restoreAllMocks());
    await expect(stopProcessTree(group, 50)).rejects.toMatchObject({ cause: refusal });
  });
});

/** Starts a process in its own group. Its parent cannot reap it until `blockedMs` have passed. */
async function startGroup(blockedMs: number): Promise<number> {
  const idle = "setInterval(() => {}, 1000)";
  const parent = spawn(
    process.execPath,
    [
      "-e",
      `const { pid } = require("node:child_process").spawn(process.execPath, ["-e", "${idle}"],
         { detached: true, stdio: "ignore" });
       require("node:fs").writeSync(1, String(pid));
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${blockedMs});
       ${idle};`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const [output] = await once(parent.stdout, "data");
  const group = Number(output);
  const kill = process.kill.bind(process);
  onTestFinished(() => {
    parent.kill("SIGKILL");
    try {
      kill(-group, "SIGKILL");
    } catch {
      // Already stopped.
    }
  });
  return group;
}
