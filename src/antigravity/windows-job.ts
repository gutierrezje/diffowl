import { dirname } from "node:path";
import { windowsSystemTool } from "../opencode/windows-tools.js";

// Exit codes of the launcher itself. Any other code comes from the command.
export const LEFT_RUNNING_EXIT_CODE = 0x0d1f_f001;
export const LAUNCH_FAILED_EXIT_CODE = 0x0d1f_f002;

/** Comes before the launcher's own error, because the command writes to the same stream. */
const ERROR_MARKER = "DIFFOWL_JOB_ERROR:";
const ERROR_END = ":DIFFOWL_JOB_END";

export function launcherError(stderr: string): string {
  // Write-Error echoes the script before the message and adds diagnostics after it.
  const message = stderr.split(ERROR_MARKER).slice(1).at(-1)?.split(ERROR_END)[0];
  return message?.replace(/\s*\r?\n\s*/g, " ").trim() || "The launcher gave no reason.";
}

/** How long processes that are already exiting may outlive the command. */
const EXIT_GRACE_MS = 1_000;

// The numbers are Windows API constants, sizes and offsets. The launcher puts itself in the job, so
// everything the command starts is in it too, whatever happens to the processes in between.
const LAUNCHER = `using System;
using System.Collections;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
public static class DiffOwlJob {
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr info, int size, IntPtr used);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  static void Check(bool ok) { if (!ok) throw new Win32Exception(); }
  public static int Run() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    Check(job != IntPtr.Zero);
    // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: only this process has the handle, so its end, however it
    // comes, stops the rest.
    int size = IntPtr.Size == 8 ? 144 : 112;
    IntPtr limits = Marshal.AllocHGlobal(size);
    Marshal.Copy(new byte[size], 0, limits, size);
    Marshal.WriteInt32(limits, 16, 0x2000);
    Check(SetInformationJobObject(job, 9, limits, size));
    Check(AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle));
    var start = new ProcessStartInfo(
      Environment.GetEnvironmentVariable("DIFFOWL_JOB_FILE"),
      Environment.GetEnvironmentVariable("DIFFOWL_JOB_ARGUMENTS"));
    start.WorkingDirectory = Environment.GetEnvironmentVariable("DIFFOWL_JOB_DIRECTORY");
    start.UseShellExecute = false;
    start.EnvironmentVariables.Clear();
    foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables()) {
      string name = (string)entry.Key;
      if (name.StartsWith("DIFFOWL_JOB_ENV_"))
        start.EnvironmentVariables[name.Substring(16)] = (string)entry.Value;
    }
    using (Process command = Process.Start(start)) {
      command.WaitForExit();
      Stopwatch clock = Stopwatch.StartNew();
      while (HasOthers(job)) {
        if (clock.ElapsedMilliseconds > ${EXIT_GRACE_MS}) return ${LEFT_RUNNING_EXIT_CODE};
        Thread.Sleep(20);
      }
      return command.ExitCode;
    }
  }
  static bool HasOthers(IntPtr job) {
    int size = 8 + 4096 * IntPtr.Size;
    IntPtr list = Marshal.AllocHGlobal(size);
    try {
      Check(QueryInformationJobObject(job, 3, list, size, IntPtr.Zero));
      int self = Process.GetCurrentProcess().Id;
      // Windows starts these for console programs. What they serve is in the job as well.
      string consoleHost = Path.Combine(Environment.SystemDirectory, "conhost.exe");
      for (int i = 0; i < Marshal.ReadInt32(list, 4); i++) {
        int id = (int)Marshal.ReadIntPtr(list, 8 + i * IntPtr.Size);
        if (id == self) continue;
        try {
          using (Process other = Process.GetProcessById(id))
            if (!consoleHost.Equals(other.MainModule.FileName, StringComparison.OrdinalIgnoreCase)) return true;
        } catch (Exception) {
          // It may have started another process and exited since the list was read, so look again.
          return true;
        }
      }
      return false;
    } finally { Marshal.FreeHGlobal(list); }
  }
}`;

// [Environment]::Exit would add two seconds here.
const SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -TypeDefinition @'
${LAUNCHER}
'@
  $code = [DiffOwlJob]::Run()
} catch {
  if ($ExecutionContext.SessionState.LanguageMode -eq 'ConstrainedLanguage') {
    # The same policy that blocks Add-Type also blocks .NET method calls.
    Write-Error -Message ("${ERROR_MARKER}" + $_.Exception.Message + "${ERROR_END}") -ErrorAction Continue
  } else {
    [Console]::Error.WriteLine("${ERROR_MARKER}" + $_.Exception.GetBaseException().Message)
  }
  $code = ${LAUNCH_FAILED_EXIT_CODE}
}
exit $code`;

interface SpawnCommand {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Runs a command in a Windows Job Object, so that Windows itself tracks every process it starts.
 *
 * The launcher passes on the command's input, output and exit code. It exits with
 * `LEFT_RUNNING_EXIT_CODE` if anything outlives the command. Killing the launcher stops the command
 * and everything it started.
 */
export function windowsJobCommand({ executable, args, cwd, env }: SpawnCommand): SpawnCommand {
  // The launcher keeps DiffOwl's environment, because PowerShell writes to the user's profile.
  const launcherEnv: NodeJS.ProcessEnv = {
    DIFFOWL_JOB_FILE: executable,
    DIFFOWL_JOB_ARGUMENTS: args.map(quoteArgument).join(" "),
    DIFFOWL_JOB_DIRECTORY: cwd,
    PSModuleAnalysisCachePath: "NUL",
  };
  // Node passes only the first spelling of a Windows variable in sorted key order.
  for (const [name, value] of Object.entries(process.env))
    if (!/^(?:DIFFOWL_JOB_|PSModuleAnalysisCachePath$)/i.test(name)) launcherEnv[name] = value;
  for (const [name, value] of Object.entries(env)) launcherEnv[`DIFFOWL_JOB_ENV_${name}`] = value;
  const powershell = windowsSystemTool("powershell");
  return {
    executable: powershell,
    // Without -InputFormat None, PowerShell could read input that is meant for the command.
    args: ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", SCRIPT],
    // PowerShell writes its caches to the current directory if the profile has no AppData folder.
    cwd: dirname(powershell),
    env: launcherEnv,
  };
}

// The rules that Windows programs use to split a command line.
function quoteArgument(argument: string): string {
  if (argument && !/[\s"]/.test(argument)) return argument;
  return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}
