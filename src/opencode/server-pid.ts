import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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

export async function removeServerPid(dependencies: ServerDependencies, recorded: string) {
  // An external listener can be stopped in a checkout without .diffowl.
  if (existsSync(dependencies.getDiffOwlDir()))
    await withPidLock(dependencies, (record) => record.remove(recorded));
}

export type PidRecord = {
  checkWritable(): void;
  publish(pid: number): void;
  remove(expected: string): void;
};

// Checkouts share listeners, and each checkout has one PID file across port
// changes. One lock per account covers both. SQLite releases the OS lock on
// process exit without holding a transaction on the findings database.
export async function withPidLock<T>(
  dependencies: ServerDependencies,
  update: (record: PidRecord) => T | Promise<T>,
  signal?: AbortSignal,
  reuseWhileBusy?: () => Promise<T | undefined>,
) {
  const directory = dependencies.getDiffOwlDir();
  const file = join(directory, "server.pid");
  const shared = await dependencies.ensureOpenCodeDirectory();
  const lock = await openSqliteDatabase(join(shared, "server.lock"));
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
        if (reuseWhileBusy) {
          const running = await reuseWhileBusy();
          if (running) return running;
          reuseWhileBusy = undefined;
        }
        if (Date.now() >= deadline)
          throw new Error(
            "Another OpenCode server command is still running. Retry when it finishes.",
          );
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    const temporary = file + "." + randomUUID();
    return await update({
      checkWritable() {
        const current = lstatSync(file, { throwIfNoEntry: false });
        if (current && !current.isFile())
          throw new Error(`Expected a regular PID file at ${file}.`);
        if (current) readServerPid(directory);
        writeFileSync(temporary, "", { mode: 0o600, flag: "wx" });
        unlinkSync(temporary);
      },
      publish(pid) {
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
