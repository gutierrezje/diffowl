import { mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function readServerPid(directory: string): string | null {
  try {
    return readFileSync(join(directory, "server.pid"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

// Launch inside the lock. A concurrent stop may find the child by port before
// its parent publishes the PID and must wait for that publication to finish.
export function launchWithPid<T extends { pid?: number }>(
  directory: string,
  launch: () => T,
  signal?: AbortSignal,
) {
  return withPidLock(
    directory,
    (file, temporary) => {
      const child = launch();
      if (child.pid) {
        writeFileSync(temporary, String(child.pid), { mode: 0o600 });
        renameSync(temporary, file);
      }
      return { child };
    },
    signal,
  );
}

export async function removeServerPid(directory: string, recorded: string) {
  try {
    await withPidLock(directory, (file) => {
      if (readServerPid(directory) === recorded) unlinkSync(file);
    });
  } catch (error) {
    // An external listener can be stopped in a checkout without .diffowl.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

async function withPidLock<T>(
  directory: string,
  update: (file: string, temporary: string) => T,
  signal?: AbortSignal,
) {
  const file = join(directory, "server.pid");
  const lock = file + ".lock";
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if (attempt >= 100)
        throw new Error(
          `Cannot update ${file}. If no server command is active, remove ${lock} and retry.`,
        );
      await delay(20);
    }
  }
  try {
    return update(file, join(lock, "pid"));
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
