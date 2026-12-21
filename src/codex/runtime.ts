import { execa } from "execa";

// Codex's cleanup watchdog can take 45s after stdin closes. Leave 2s for
// each termination signal after the 46s clean-exit grace period.
export const CODEX_REVIEW_CLOSE_TIMEOUT_MS = 50_000;

type VersionCommand = (
  command: string,
  args: string[],
  options: { timeout: number },
) => PromiseLike<{ stdout: string }>;

const executeVersionCommand: VersionCommand = (command, args, options) =>
  execa(command, args, options);

export function getCodexExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return env["DIFFOWL_CODEX_EXECUTABLE"]?.trim() || "codex";
}

export async function getInstalledCodexVersion(
  execute: VersionCommand = executeVersionCommand,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  try {
    const { stdout } = await execute(getCodexExecutable(env), ["--version"], { timeout: 5_000 });
    const trimmed = stdout.trim();
    if (trimmed === "") return null;
    return trimmed.match(/\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0] ?? trimmed;
  } catch {
    return null;
  }
}
