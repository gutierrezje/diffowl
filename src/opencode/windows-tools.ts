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

// Launch the native binary behind npm's Windows shim so the child handle
// and PID belong to the server itself, including on failed startup.
export async function windowsOpenCodeExecutable(
  command: string,
  major: 1 | 2,
  canAccess: (file: string) => Promise<void>,
): Promise<string> {
  if (win32.basename(command).toLowerCase() === "opencode.exe") return command;

  // Local npm shims live in node_modules/.bin, global shims in the prefix.
  const directory = win32.dirname(command);
  const modules = directory.toLowerCase().endsWith("\\node_modules\\.bin")
    ? win32.dirname(directory)
    : win32.join(directory, "node_modules");
  const pkg = major === 1 ? "opencode-ai" : "@opencode/cli";
  const executable = win32.join(modules, pkg, "bin", "opencode.exe");
  try {
    await canAccess(executable);
  } catch {
    throw new Error(`Could not locate the OpenCode ${major} executable. Reinstall ${pkg}.`);
  }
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
    case "netstat":
      return win32.join(dir, command + ".exe");
    default:
      throw new Error("Expected an absolute OpenCode command.");
  }
}
