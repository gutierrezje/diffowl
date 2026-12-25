import { execa } from "execa";
import { windowsSystemTool } from "../opencode/windows-tools.js";

export interface ExitedCommand {
  pid: number;
  /** Just before and just after the call that created the process. */
  launchedAt: number;
  startedAt: number;
}

// Leaves time for the repository check within the 30 seconds the CLI allows after Ctrl+C.
export const CLEANUP_MS = 10_000;
// The first PowerShell start on a busy machine can take more than ten seconds. After Ctrl+C the
// caller stops waiting sooner.
const POWERSHELL_START_MS = 20_000;
// A little more than one Windows clock tick, which is about 16ms. Date.now() can run that far
// behind process creation times.
const CLOCK_LAG_MS = 20;
// PowerShell itself exits with 1 when a script fails.
const UNCONFIRMED_EXIT_CODE = 3;

/**
 * Stops everything an exited command left running. Returns whether there was anything.
 *
 * Call this directly in the command's exit event. Node holds the PID until that event returns, so
 * the PowerShell process started here is newer than all of the command's children and older than
 * any other use of the PID. Its creation time marks the exit on the clock that Windows uses for
 * them, which Date.now() does not follow exactly.
 *
 * Windows keeps the parent PID on a process after that parent exits, but it also reuses PIDs.
 * A process belongs to a parent only if it was created while that parent ran. The Windows
 * console host exits on its own, but what it started counts. A helper whose own parent exited
 * before this check cannot be traced back.
 */
export async function stopWindowsDescendants(command: ExitedCommand): Promise<boolean> {
  // One PowerShell process does every pass because starting it takes most of the time.
  // Children certainly belong to a parent between From and To. Between UnsureFrom and UnsureTo, one
  // could belong to another process with the same PID, so it is reported and not stopped.
  const script = `$ErrorActionPreference = 'Stop'
$clock = [Diagnostics.Stopwatch]::StartNew()
$epoch = [DateTimeOffset]::FromUnixTimeMilliseconds(0)
# Keyed by PID and creation time, so that each process has one entry.
$parents = @{ agy = @{
  Id = ${command.pid}
  From = $epoch.AddMilliseconds(${command.startedAt + CLOCK_LAG_MS})
  # A child can have this exact time, because Windows may record creation times in clock ticks.
  To = [DateTimeOffset][Diagnostics.Process]::GetCurrentProcess().StartTime
  UnsureFrom = $epoch.AddMilliseconds(${command.launchedAt - CLOCK_LAG_MS})
  UnsureTo = $epoch.AddMilliseconds(${command.startedAt + CLOCK_LAG_MS})
} }
$stopped = @{}
$found = $false
$attachedHost = 'conhost\\.exe"?\\s+(0x|(--(headless|inheritcursor|resizeQuirk|(width|height|signal|feature)\\s+\\S+)\\s+)*--server\\s+0x)'
$consoleHost = Join-Path ([Environment]::SystemDirectory) 'conhost.exe'
while ($clock.ElapsedMilliseconds -lt ${CLEANUP_MS}) {
  # Creation times below are cut to the microsecond, so step back by one.
  $seen = [DateTimeOffset]::Now.AddTicks(-10)
  $children = @{}
  foreach ($p in ([wmisearcher]'SELECT ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, CreationDate FROM Win32_Process').Get()) {
    if ($p.ProcessId -eq $PID) { continue }
    if (-not $p.CreationDate) {
      $children[[int]$p.ParentProcessId] += @(@{ Id = [int]$p.ProcessId; Name = $p.Name; From = $null })
      continue
    }
    $created = [DateTimeOffset][Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate)
    if ($stopped.ContainsKey("$($p.ProcessId) $($created.Ticks)")) { continue }
    # Windows passes a handle to the hosts that it attaches. Any other host was started to run a command.
    $isHost = $p.ExecutablePath -eq $consoleHost -and $p.CommandLine -match $attachedHost
    $children[[int]$p.ParentProcessId] += @(@{ Id = [int]$p.ProcessId; Name = $p.Name; From = $created; IsHost = $isHost })
  }
  $running = [ordered]@{}
  $unsure = [Collections.ArrayList]@()
  foreach ($parent in $parents.Values) {
    foreach ($child in $children[$parent.Id]) {
      # Windows can withhold the creation time, which leaves nothing to tell the owners apart.
      if ($null -eq $child.From) { [void]$unsure.Add($child) }
      elseif ($child.From -ge $parent.From -and $child.From -le $parent.To) { $running["$($child.Id) $($child.From.Ticks)"] = $child }
      elseif ($child.From -ge $parent.UnsureFrom -and $child.From -le $parent.UnsureTo) { [void]$unsure.Add($child) }
    }
  }
  for ($i = 0; $i -lt $running.Count; $i++) {
    $parent = $running[$i]
    foreach ($child in $children[$parent.Id]) {
      # The parent may have exited while the list was read. Leave newer children for the next pass.
      if ($null -eq $child.From -or $child.From -ge $seen) { [void]$unsure.Add($child) }
      elseif ($child.From -ge $parent.From) { $running["$($child.Id) $($child.From.Ticks)"] = $child }
    }
  }
  $left = @($running.Values | Where-Object { -not $_.IsHost })
  if (-not $left.Count -and -not $unsure.Count) {
    $found
    exit 0
  }
  if ($left.Count) { $found = $true }
  foreach ($key in @($running.Keys)) {
    # A process that survived an earlier pass keeps its entry if a handle to it is open.
    $target = if ($parents[$key].Process) { $parents[$key] } else { $running[$key] }
    if (-not $target.Process) {
      # If it exits before its handle opens, its PID may already belong to another process.
      $target.To = $seen.AddTicks(-1)
      $target.UnsureFrom = $seen
      try {
        $process = [Diagnostics.Process]::GetProcessById($target.Id)
        [void]$process.Handle
        if (-not $target.IsHost -and [Math]::Abs(([DateTimeOffset]$process.StartTime - $target.From).TotalMilliseconds) -lt 1) {
          # Windows cannot reuse a PID while a handle to its process is open, so keep this one.
          $target.Process = $process
          $target.To = [DateTimeOffset]::MaxValue
        }
      } catch {
        # It may have exited already. The next pass finds it again if it has not.
      }
      $target.UnsureTo = [DateTimeOffset]::Now.AddMilliseconds(${CLOCK_LAG_MS})
      $parents[$key] = $target
    }
    if ($target.Process) {
      try { $target.Process.Kill() } catch { }
      $wait = [Math]::Max(0, [Math]::Min(1000, ${CLEANUP_MS} - $clock.ElapsedMilliseconds))
      try { if ($target.Process.WaitForExit([int]$wait)) { $stopped[$key] = $true } } catch { }
    }
  }
}
(@($left) + @($unsure) | Where-Object { $_ -and -not ($_.From -and $stopped.ContainsKey("$($_.Id) $($_.From.Ticks)")) } | ForEach-Object { "$($_.Name) ($($_.Id))" } | Select-Object -Unique) -join ', '
exit ${UNCONFIRMED_EXIT_CODE}`;
  const cleanup = execa(
    windowsSystemTool("powershell"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { reject: false, timeout: POWERSHELL_START_MS + CLEANUP_MS },
  );
  // Hold the PID until the tick is over, so that another process using it cannot have a child with
  // the cleanup's creation time.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CLOCK_LAG_MS);
  const result = await cleanup;
  if (result.failed) {
    let detail = `PowerShell failed. ${result.stderr.trim() || result.shortMessage}`;
    if (result.timedOut) {
      detail = `PowerShell did not finish within ${(POWERSHELL_START_MS + CLEANUP_MS) / 1_000} seconds.`;
    } else if (result.exitCode === UNCONFIRMED_EXIT_CODE) {
      const processes = result.stdout.trim();
      detail = processes
        ? `After ${CLEANUP_MS / 1_000} seconds these processes were still running or could not be identified: ${processes}.`
        : `DiffOwl stopped every process it found, but could not check again within ${CLEANUP_MS / 1_000} seconds.`;
    }
    throw new Error(`Could not confirm Antigravity process shutdown. ${detail}`);
  }
  return result.stdout.trim() === "True";
}
