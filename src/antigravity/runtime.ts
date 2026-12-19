import { tmpdir } from "node:os";
import { execa } from "execa";

export function getAntigravityExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return env["DIFFOWL_ANTIGRAVITY_EXECUTABLE"]?.trim() || "agy";
}

export function antigravityEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const allowed = new Set([
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMP",
    "TMPDIR",
    "TEMP",
    "LANG",
    "TERM",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
    "MOCK_AGY_MODE",
    "MOCK_AGY_EVIDENCE",
  ]);
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries({ ...process.env, ...overrides })) {
    if (value !== undefined && (allowed.has(key) || key.startsWith("LC_"))) {
      environment[key] = value;
    }
  }
  environment["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true";
  return environment;
}

export async function getInstalledAntigravityVersion(): Promise<string | null> {
  try {
    const { stdout } = await execa(getAntigravityExecutable(), ["--version"], {
      cwd: tmpdir(),
      env: antigravityEnvironment(),
      extendEnv: false,
      timeout: 5_000,
    });
    return stdout.match(/\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0] ?? null;
  } catch {
    return null;
  }
}
