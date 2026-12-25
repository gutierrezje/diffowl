import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, sep } from "node:path";

/**
 * A temporary root that Antigravity accepts. On Windows the default one is inside the home
 * directory, so a developer's own ~/.agents would count as inherited customization.
 */
export function antigravityTemporaryRoot(): string {
  const fromHome = relative(homedir(), tmpdir());
  const insideHome = fromHome !== ".." && !fromHome.startsWith(`..${sep}`) && !isAbsolute(fromHome);
  return process.platform === "win32" && insideHome && existsSync(join(homedir(), ".agents"))
    ? parse(homedir()).root
    : tmpdir();
}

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
