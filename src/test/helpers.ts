import { rm } from "node:fs/promises";
import { expect, onTestFinished, vi } from "vitest";

export async function removeTempDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!isRetryableFsError(error) || attempt === 4) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

export function isRetryableFsError(cause: unknown): boolean {
  return (
    cause instanceof Error && "code" in cause && (cause.code === "EBUSY" || cause.code === "EPERM")
  );
}

/**
 * Makes `process.kill` answer as macOS does while a group's processes are dead but not yet reaped:
 * the first few signals to a group arrive but report EPERM.
 */
export function reportUnreapedGroup(): void {
  const kill = process.kill.bind(process);
  let refusals = 3;
  const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid >= 0 || refusals === 0) return kill(pid, signal);
    refusals -= 1;
    try {
      kill(pid, signal);
    } catch {
      // The group is already gone. Keep reporting it as unreaped.
    }
    throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  });
  onTestFinished(() => {
    spy.mockRestore();
    expect(refusals).toBe(0);
  });
}
