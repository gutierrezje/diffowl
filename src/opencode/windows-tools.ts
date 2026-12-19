import { existsSync } from "node:fs";
import { win32 } from "node:path";

// Windows command lookup implicitly searches the checkout first. Only consider
// explicit, fully qualified PATH entries for both launch and listener checks.
export function windowsOpenCode(
  path = process.env["PATH"] ?? "",
  exists: (file: string) => boolean = existsSync,
): string {
  for (const entry of path.split(";")) {
    const directory = entry.replace(/^"(.*)"$/, "$1");
    const { root } = win32.parse(directory);
    if (!win32.isAbsolute(directory) || root.length < 3) continue;
    for (const file of ["opencode.exe", "opencode.cmd", "opencode.bat"]) {
      const command = win32.join(directory, file);
      if (exists(command)) return command;
    }
  }
  throw new Error("opencode not found on PATH.");
}

// npm's Windows shims launch a command interpreter. For OpenCode 2, launch the
// native binary so the managed PID is also the listener PID.
export function windowsOpenCodeExecutable(
  command: string,
  exists: (file: string) => boolean = existsSync,
): string {
  if (win32.basename(command).toLowerCase() === "opencode.exe") return command;

  const directory = win32.dirname(command);
  // A local npm shim lives in node_modules/.bin; a global one lives in the prefix.
  const modules =
    win32.basename(directory).toLowerCase() === ".bin"
      ? win32.dirname(directory)
      : win32.join(directory, "node_modules");
  const executable = win32.join(modules, "@opencode", "cli", "bin", "opencode.exe");
  if (exists(executable)) return executable;

  throw new Error("Could not locate the OpenCode 2 executable. Reinstall @opencode/cli.");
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
