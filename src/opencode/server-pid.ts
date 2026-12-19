import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openSqliteDatabase } from "../state/sqlite.js";
import type { ServerDependencies } from "./server.js";

export function readServerPid(directory: string): string | null {
  try {
    return readFileSync(join(directory, "server.pid"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function removeServerPid(
  port: number,
  dependencies: ServerDependencies,
  recorded: string,
) {
  // An external listener can be stopped in a checkout without .diffowl.
  if (existsSync(dependencies.getDiffOwlDir()))
    await withPidLock(port, dependencies, (record) => record.remove(recorded));
}

export type PidRecord = {
  publish(pid: number): void;
  remove(expected: string): void;
};

// Checkouts share a listener by account and port. SQLite holds its OS lock
// across awaits and releases it on process exit. This file is independent of
// state.db. Only the checkout that launches the server writes a PID record.
export async function withPidLock<T>(
  port: number,
  dependencies: ServerDependencies,
  update: (record: PidRecord) => T | Promise<T>,
  signal?: AbortSignal,
) {
  const directory = dependencies.getDiffOwlDir();
  const file = join(directory, "server.pid");
  const shared = await dependencies.ensureOpenCodeDirectory();
  const lock = await openSqliteDatabase(join(shared, `${port}.lock`));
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
            `Another OpenCode command is still using port ${port}. Retry when it finishes.`,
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
