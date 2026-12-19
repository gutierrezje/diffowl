import { mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function readServerPid(directory: string): string | null {
  try {
    return readFileSync(join(directory, "server.pid"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function removeServerPid(directory: string, recorded: string) {
  try {
    await withPidLock(directory, (record) => record.remove(recorded));
  } catch (error) {
    // An external listener can be stopped in a checkout without .diffowl.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

type PidRecord = {
  publish(pid: number): void;
  remove(expected: string): void;
};

// The lock spans the port check, launch and readiness. A second CLI process
// must see either a reusable listener or the first launch's completed cleanup.
export async function withPidLock<T>(
  directory: string,
  update: (record: PidRecord) => T | Promise<T>,
  signal?: AbortSignal,
) {
  const file = join(directory, "server.pid");
  const lock = file + ".lock";
  const deadline = Date.now() + 30_000;
  for (;;) {
    signal?.throwIfAborted();
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if (Date.now() >= deadline)
        throw new Error(
          `Cannot update ${file}. If no server command is active, remove ${lock} and retry.`,
        );
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  try {
    return await update({
      publish(pid) {
        const temporary = join(lock, "pid");
        writeFileSync(temporary, String(pid), { mode: 0o600 });
        renameSync(temporary, file);
      },
      remove(expected) {
        if (readServerPid(directory) === expected) unlinkSync(file);
      },
    });
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
