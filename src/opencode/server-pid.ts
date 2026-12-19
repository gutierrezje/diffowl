import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openSqliteDatabase } from "../state/sqlite.js";

export function readServerPid(directory: string): string | null {
  try {
    return readFileSync(join(directory, "server.pid"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function removeServerPid(directory: string, recorded: string) {
  // An external listener can be stopped in a checkout without .diffowl.
  if (existsSync(directory)) await withPidLock(directory, (record) => record.remove(recorded));
}

export type PidRecord = {
  publish(pid: number): void;
  remove(expected: string): void;
};

// SQLite holds an OS lock for the lifetime of the connection, even across
// awaits. This empty file is independent of state.db and needs no stale-lock
// recovery when the CLI is interrupted.
export async function withPidLock<T>(
  directory: string,
  update: (record: PidRecord) => T | Promise<T>,
  signal?: AbortSignal,
) {
  const file = join(directory, "server.pid");
  const lock = await openSqliteDatabase(join(directory, "server.lock"));
  try {
    const deadline = Date.now() + 90_000;
    for (;;) {
      signal?.throwIfAborted();
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        // SQLITE_BUSY. Yield between attempts so a same-process owner can finish.
        if (!(error instanceof Error && "errcode" in error && error.errcode === 5)) throw error;
        if (Date.now() >= deadline)
          throw new Error(
            `Another OpenCode command is still updating ${file}. Retry when it finishes.`,
          );
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    return await update({
      publish(pid) {
        const temporary = file + "." + randomUUID();
        writeFileSync(temporary, String(pid), { mode: 0o600, flag: "wx" });
        try {
          renameSync(temporary, file);
        } catch (error) {
          unlinkSync(temporary);
          throw error;
        }
      },
      remove(expected) {
        if (readServerPid(directory) === expected) unlinkSync(file);
      },
    });
  } finally {
    lock.close();
  }
}
