import { mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function readServerPid(directory: string): string | null {
  try {
    return readFileSync(join(directory, "server.pid"), "utf8");
  } catch {
    return null;
  }
}

// Starts and stops run in different CLI processes. Serialize compare-and-remove
// with publication, and rename so readers never see a partially written PID.
export async function updateServerPid(
  directory: string,
  action: "publish" | "remove",
  pid: string,
) {
  const file = join(directory, "server.pid");
  const lock = file + ".lock";
  for (let attempt = 0; ; attempt++) {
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
    if (action === "publish") {
      const temporary = join(lock, "pid");
      writeFileSync(temporary, pid, { mode: 0o600 });
      renameSync(temporary, file);
    } else if (readServerPid(directory) === pid) {
      unlinkSync(file);
    }
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
