import { execa } from "execa";
import { windowsSystemTool } from "../opencode/windows-tools.js";

export interface ExitedCommand {
  pid: number;
  /** Just before and just after the call that created the process. */
  launchedAt: number;
  startedAt: number;
  exitedAt: number;
}

// Leaves time for the repository check within the 30 seconds the CLI allows after Ctrl+C.
export const CLEANUP_MS = 10_000;
const CLOCK_LAG_MS = 20;

/**
 * Stops everything an exited command left running. Returns whether there was anything.
 *
 * Windows keeps the parent PID on a process after that parent exits, but it also reuses PIDs.
 * A process belongs to a parent only if it was created while that parent ran. The console host
 * exits on its own. A helper whose own parent exited before this check cannot be traced back.
 */
export async function stopWindowsDescendants(command: ExitedCommand): Promise<boolean> {
  // One PowerShell process does every pass because starting it takes most of the time.
  // Children certainly belong to a parent between From and To. Between UnsureFrom and UnsureTo, one
  // could belong to another process with the same PID, so it is reported and not stopped.
  // Date.now() can run one clock tick, about 16ms, behind process creation times, so the command
  // can have started a child just after exitedAt. The second entry covers those. Node closes its
  // handle only after the exit event, so they are certain unless the PID is seen to be reused.
  const script = `$ErrorActionPreference = 'Stop'
$clock = [Diagnostics.Stopwatch]::StartNew()
$epoch = [DateTimeOffset]::FromUnixTimeMilliseconds(0)
$exited = $epoch.AddMilliseconds(${command.exitedAt})
$lateEnd = $exited.AddMilliseconds(${CLOCK_LAG_MS})
$parents = [Collections.ArrayList]@(@{
  Id = ${command.pid}
  From = $epoch.AddMilliseconds(${command.startedAt})
  To = $exited
  UnsureFrom = $epoch.AddMilliseconds(${command.launchedAt - CLOCK_LAG_MS})
  UnsureTo = $epoch.AddMilliseconds(${command.startedAt})
}, @{ Id = ${command.pid}; From = $exited; To = $lateEnd; UnsureFrom = $exited; UnsureTo = $lateEnd })
$stopped = @{}
while ($clock.ElapsedMilliseconds -lt ${CLEANUP_MS}) {
  $seen = [DateTimeOffset]::Now
  $children = @{}
  foreach ($p in ([wmisearcher]'SELECT ProcessId, ParentProcessId, Name, CreationDate FROM Win32_Process').Get()) {
    if ($p.Name -eq 'conhost.exe') { continue }
    if (-not $p.CreationDate) {
      $children[[int]$p.ParentProcessId] += @(@{ Id = [int]$p.ProcessId; From = $null })
      continue
    }
    $created = [DateTimeOffset][Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate)
    if ($p.ProcessId -eq ${command.pid} -and $created -ge $exited) { $parents[1].From = $lateEnd }
    if ($stopped.ContainsKey("$($p.ProcessId) $($created.Ticks)")) { continue }
    $children[[int]$p.ParentProcessId] += @(@{ Id = [int]$p.ProcessId; From = $created })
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
  if (-not $running.Count -and -not $unsure) {
    $parents.Count -gt 2
    exit 0
  }
  for ($i = 0; $i -lt $running.Count; $i++) {
    foreach ($child in $children[$running[$i].Id]) {
      if ($null -ne $child.From -and $child.From -ge $running[$i].From) { [void]$running.Add($child) }
    }
  }
  foreach ($target in $running) {
    # If it exits before its handle opens, its PID may already belong to another process.
    $target.To = $seen
    $target.UnsureFrom = $seen
    try {
      $process = [Diagnostics.Process]::GetProcessById($target.Id)
      [void]$process.Handle
      if ([Math]::Abs(([DateTimeOffset]$process.StartTime - $target.From).TotalMilliseconds) -lt 1) {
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
