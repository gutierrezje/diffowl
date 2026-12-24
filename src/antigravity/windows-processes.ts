import { execa } from "execa";
import { windowsSystemTool } from "../opencode/windows-tools.js";

export interface ExitedCommand {
  pid: number;
  /** Just before and just after the call that created the process. */
  launchedAt: number;
  startedAt: number;
  /** From holdExitedPid. */
  exitedAt: number;
}

// Leaves time for the repository check within the 30 seconds the CLI allows after Ctrl+C.
export const CLEANUP_MS = 10_000;
// Date.now() can run one clock tick, about 16ms, behind process creation times.
const CLOCK_LAG_MS = 20;

/**
 * Call this in the command's exit event. Returns a time that is after everything it started, and
 * before Windows can reuse its PID.
 *
 * Node keeps the process handle, and so the PID, until the exit event returns. Blocking here for
 * the length of the clock lag keeps the PID taken for the whole time that is added.
 */
export function holdExitedPid(): number {
  const exitedAt = Date.now() + CLOCK_LAG_MS;
  const end = performance.now() + CLOCK_LAG_MS;
  const never = new Int32Array(new SharedArrayBuffer(4));
  for (let left = CLOCK_LAG_MS; left > 0; left = end - performance.now()) {
    Atomics.wait(never, 0, 0, left);
  }
  return exitedAt;
}

/**
 * Stops everything an exited command left running. Returns whether there was anything.
 *
 * Windows keeps the parent PID on a process after that parent exits, but it also reuses PIDs.
 * A process belongs to a parent only if it was created while that parent ran. The Windows
 * console host exits on its own, but what it started counts. A helper whose own parent exited before this check cannot be traced back.
 */
export async function stopWindowsDescendants(command: ExitedCommand): Promise<boolean> {
  // One PowerShell process does every pass because starting it takes most of the time.
  // Children certainly belong to a parent between From and To. Between UnsureFrom and UnsureTo, one
  // could belong to another process with the same PID, so it is reported and not stopped.
  const script = `$ErrorActionPreference = 'Stop'
$clock = [Diagnostics.Stopwatch]::StartNew()
$epoch = [DateTimeOffset]::FromUnixTimeMilliseconds(0)
$parents = [Collections.ArrayList]@(@{
  Id = ${command.pid}
  From = $epoch.AddMilliseconds(${command.startedAt + CLOCK_LAG_MS})
  To = $epoch.AddMilliseconds(${command.exitedAt})
  UnsureFrom = $epoch.AddMilliseconds(${command.launchedAt - CLOCK_LAG_MS})
  UnsureTo = $epoch.AddMilliseconds(${command.startedAt + CLOCK_LAG_MS})
})
$stopped = @{}
$found = $false
$consoleHost = Join-Path ([Environment]::SystemDirectory) 'conhost.exe'
while ($clock.ElapsedMilliseconds -lt ${CLEANUP_MS}) {
  $seen = [DateTimeOffset]::Now
  $children = @{}
  foreach ($p in ([wmisearcher]'SELECT ProcessId, ParentProcessId, ExecutablePath, CreationDate FROM Win32_Process').Get()) {
    if (-not $p.CreationDate) {
      $children[[int]$p.ParentProcessId] += @(@{ Id = [int]$p.ProcessId; From = $null })
      continue
    }
    $created = [DateTimeOffset][Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate)
    if ($stopped.ContainsKey("$($p.ProcessId) $($created.Ticks)")) { continue }
    $isHost = $p.ExecutablePath -eq $consoleHost
    $children[[int]$p.ParentProcessId] += @(@{ Id = [int]$p.ProcessId; From = $created; IsHost = $isHost })
  }
  $running = [Collections.ArrayList]@()
  $unsure = $false
  foreach ($parent in $parents) {
    foreach ($child in $children[$parent.Id]) {
      # Windows can withhold the creation time, which leaves nothing to tell the owners apart.
      if ($null -eq $child.From) { $unsure = $true }
      elseif ($child.From -ge $parent.From -and $child.From -le $parent.To) { [void]$running.Add($child) }
      elseif ($child.From -ge $parent.UnsureFrom -and $child.From -le $parent.UnsureTo) { $unsure = $true }
    }
  }
  for ($i = 0; $i -lt $running.Count; $i++) {
    foreach ($child in $children[$running[$i].Id]) {
      if ($null -eq $child.From) { $unsure = $true }
      elseif ($child.From -ge $running[$i].From) { [void]$running.Add($child) }
    }
  }
  $left = @($running | Where-Object { -not $_.IsHost })
  if (-not $left.Count -and -not $unsure) {
    $found
    exit 0
  }
  if ($left.Count) { $found = $true }
  foreach ($target in $running) {
    # If it exits before its handle opens, its PID may already belong to another process.
    $target.To = $seen
    $target.UnsureFrom = $seen
    try {
      $process = [Diagnostics.Process]::GetProcessById($target.Id)
      [void]$process.Handle
      if (-not $target.IsHost -and [Math]::Abs(([DateTimeOffset]$process.StartTime - $target.From).TotalMilliseconds) -lt 1) {
        # Windows cannot reuse a PID while a handle to its process is open, so keep this one.
        $target.Process = $process
        $target.To = [DateTimeOffset]::MaxValue
        $process.Kill()
        if ($process.WaitForExit(1000)) { $stopped["$($target.Id) $($target.From.Ticks)"] = $true }
      }
    } catch {
      # It may have exited already. The next pass finds it again if it has not.
    }
    $target.UnsureTo = [DateTimeOffset]::Now.AddMilliseconds(${CLOCK_LAG_MS})
    [void]$parents.Add($target)
  }
}
exit 1`;
  const result = await execa(
    windowsSystemTool("powershell"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { reject: false, timeout: CLEANUP_MS + 1_000 },
  );
  if (result.failed) throw new Error("Could not confirm Antigravity process shutdown.");
  return result.stdout.trim() === "True";
}
