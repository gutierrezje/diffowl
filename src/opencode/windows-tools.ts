import { access } from "node:fs/promises";
import { win32 } from "node:path";

// Windows command lookup implicitly searches the checkout first. Only consider
// explicit, fully qualified PATH entries for both launch and listener checks.
export async function windowsOpenCode(
  path = process.env["PATH"] ?? "",
  canAccess: (file: string) => Promise<void> = access,
  signal?: AbortSignal,
): Promise<string> {
  for (const entry of path.split(";")) {
    signal?.throwIfAborted();
    const directory = entry.replace(/^"(.*)"$/, "$1");
    const { root } = win32.parse(directory);
    if (!win32.isAbsolute(directory) || root.length < 3) continue;
    for (const file of ["opencode.exe", "opencode.cmd", "opencode.bat"]) {
      const command = win32.join(directory, file);
      try {
        await canAccess(command);
      } catch {
        signal?.throwIfAborted();
        continue;
      }
      signal?.throwIfAborted();
      return command;
    }
  }
  throw new Error("opencode not found on PATH.");
}

// Resolve the native binary behind npm's Windows shim. OpenCode 2 launches it
// directly so the managed PID is also the listener PID.
export async function windowsOpenCodeExecutable(
  command: string,
  canAccess: (file: string) => Promise<void> = access,
  signal?: AbortSignal,
  version: "v1" | "v2" = "v2",
): Promise<string> {
  signal?.throwIfAborted();
  if (win32.basename(command).toLowerCase() === "opencode.exe") return command;

  const directory = win32.dirname(command);
  // A local npm shim lives in node_modules/.bin; a global one lives in the prefix.
  const modules = directory.toLowerCase().endsWith("\\node_modules\\.bin")
    ? win32.dirname(directory)
    : win32.join(directory, "node_modules");
  const packageDir =
    version === "v1" ? win32.join(modules, "opencode-ai") : win32.join(modules, "@opencode", "cli");
  const executable = win32.join(packageDir, "bin", "opencode.exe");
  try {
    await canAccess(executable);
  } catch {
    signal?.throwIfAborted();
    const packageName = version === "v1" ? "opencode-ai" : "@opencode/cli";
    const major = version === "v1" ? "1" : "2";
    throw new Error(`Could not locate the OpenCode ${major} executable. Reinstall ${packageName}.`);
  }
  signal?.throwIfAborted();
  return executable;
}

export function windowsSystemTool(command: string): string {
  if (win32.isAbsolute(command)) return command;
  const root = process.env["SystemRoot"];
  if (!root || !win32.isAbsolute(root)) throw new Error("Cannot locate Windows system tools.");
  const dir = win32.join(root, "System32");
  switch (command) {
    case "powershell":
      return win32.join(dir, "WindowsPowerShell", "v1.0", "powershell.exe");
    case "wmic":
      return win32.join(dir, "wbem", "wmic.exe");
    case "netstat":
    case "tasklist":
      return win32.join(dir, command + ".exe");
    default:
      throw new Error("Expected an absolute OpenCode command.");
  }
}
