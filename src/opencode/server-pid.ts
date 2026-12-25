import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openSqliteDatabase, SQLITE_BUSY } from "../state/sqlite.js";

export function readServerPid(directory: string): string | null {
  try {
    return readFileSync(join(directory, "server.pid"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export type PidRecord = {
  prepare(): void;
  publish(pid: number): void;
  remove(expected: string): void;
};

export async function removeServerPid(directory: string, recorded: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (readServerPid(directory) !== recorded) return;
  await withPidLock(directory, (record) => record.remove(recorded), signal);
}

// The checkout has a single PID record even if its configured port changes.
// Always take this lock after the listener lock, never in the opposite order.
export function withPidLock<T>(
  directory: string,
  update: (record: PidRecord) => T | Promise<T>,
  signal?: AbortSignal,
) {
  const file = join(directory, "server.pid");
  return withLock(
    join(directory, "server.lock"),
    () => {
      function replace(value: string | null) {
        const temporary = file + "." + randomUUID();
        writeFileSync(temporary, value ?? "", { mode: 0o600, flag: "wx" });
        if (value === null) return unlinkSync(temporary);
        try {
          renameSync(temporary, file);
        } catch (error) {
          unlinkSync(temporary);
          throw error;
        }
      }

      return update({
        prepare() {
          const current = lstatSync(file, { throwIfNoEntry: false });
          if (current && !current.isFile())
            throw new Error(`Expected a regular PID file at ${file}.`);
          // Exercise replacement of the actual record before stopping a shared server.
          replace(readServerPid(directory));
        },
        publish: (pid) => replace(String(pid)),
        remove(expected) {
          if (readServerPid(directory) === expected) unlinkSync(file);
        },
      });
    },
    signal,
  );
}

// SQLite releases its OS lock on process exit. These empty files are independent
// of state.db, so waiting for a server never blocks findings or review publication.
export async function withLock<T>(path: string, run: () => T | Promise<T>, signal?: AbortSignal) {
  const lock = await openSqliteDatabase(path).catch((cause: Error) => {
    throw new Error(
      `Could not open the OpenCode server lock at ${path}. Check directory permissions.`,
      { cause },
    );
  });
  try {
    const deadline = Date.now() + 90_000;
    for (;;) {
      signal?.throwIfAborted();
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        // Yield so a same-process owner can finish.
        if (!(error instanceof Error && "errcode" in error && error.errcode === SQLITE_BUSY))
          throw error;
        if (Date.now() >= deadline)
          throw new Error(
            "Another OpenCode server command is still running. Retry when it finishes.",
          );
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    return await run();
  } finally {
    lock.close();
  }
}
