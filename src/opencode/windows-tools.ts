import { access, realpath } from "node:fs/promises";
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
  canAccess: (file: string) => Promise<void> = access,
  signal?: AbortSignal,
  version: "v1" | "v2" = "v2",
  resolvePath: (path: string) => Promise<string> = realpath,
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
  const available = async (path: string) => {
    signal?.throwIfAborted();
    const found = await canAccess(path).then(
      () => true,
      () => false,
    );
    signal?.throwIfAborted();
    return found;
  };
  if (await available(executable)) return executable;
  if (version === "v2") {
    throw new Error("Could not locate the OpenCode 2 executable. Reinstall @opencode/cli.");
  }

  // Older v1 launchers resolve from their real directory, including inside
  // pnpm's virtual store. They prefer the nearest package before CPU variants.
  const launcher = win32.join(packageDir, "bin", "opencode");
  if (await available(launcher)) {
    const actual = win32.dirname(win32.dirname(await resolvePath(launcher)));
    signal?.throwIfAborted();
    const name = "opencode-windows-" + process.arch;
    const roots = new Set([win32.join(actual, "node_modules")]);
    const siblings = win32.dirname(actual);
    if (win32.basename(siblings).toLowerCase() === "node_modules") roots.add(siblings);
    roots.add(modules);
    for (const root of roots) {
      const standard = win32.join(root, name, "bin", "opencode.exe");
      const baseline = win32.join(root, name + "-baseline", "bin", "opencode.exe");
      const hasStandard = await available(standard);
      if (process.arch === "x64" && (await available(baseline))) {
        if (!hasStandard || !(await supportsAvx2(signal))) return baseline;
      }
      if (hasStandard) return standard;
    }
  }
  throw new Error("Could not locate the OpenCode 1 executable. Reinstall opencode-ai.");
}

// Match the legacy launcher's CPU choice when both x64 packages are present.
async function supportsAvx2(signal?: AbortSignal) {
  const { execa } = await import("execa");
  const script = `$cpu = Add-Type -Name CPU -Namespace Win32 -PassThru -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern bool IsProcessorFeaturePresent(int feature);'
    $cpu::IsProcessorFeaturePresent(40)`;
  try {
    const { stdout } = await execa(
      windowsSystemTool("powershell"),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 3000, ...(signal && { cancelSignal: signal }) },
    );
    signal?.throwIfAborted();
    return stdout.trim().toLowerCase() === "true";
  } catch {
    signal?.throwIfAborted();
    return false;
  }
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
