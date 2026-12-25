import { setTimeout as delay } from "node:timers/promises";
import { execa } from "execa";

/**
 * Whether a process group still has members. A member that has exited counts until it is reaped.
 * Always false on Windows, which has no process groups.
 */
export function processGroupExists(group: number): boolean {
  return process.platform !== "win32" && signalGroup(group, 0) !== "gone";
}

/** Stops a process and its descendants. `pid` must lead its own process group, except on Windows. */
export async function stopProcessTree(pid: number, timeoutMs = 5_000): Promise<void> {
  if (process.platform === "win32") {
    await execa("taskkill", ["/pid", String(pid), "/t", "/f"], {
      reject: false,
      timeout: timeoutMs,
      stdout: "ignore",
      stderr: "ignore",
    });
    return;
  }
  // Only the group's absence proves that it stopped. macOS answers EPERM when every member has
  // exited but is not reaped yet, so a refused signal proves nothing.
  // Resend instead of only probing: a process that is forking can escape a single SIGKILL.
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const result = signalGroup(pid, "SIGKILL");
    if (result === "gone") return;
    if (performance.now() >= deadline) {
      const cause = result === "sent" ? undefined : result;
      throw new Error(`Could not confirm that process group ${pid} stopped.`, { cause });
    }
    await delay(20);
  }
}

function signalGroup(group: number, signal: NodeJS.Signals | 0): "sent" | "gone" | Error {
  try {
    process.kill(-group, signal);
    return "sent";
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return "code" in error && error.code === "ESRCH" ? "gone" : error;
  }
}
