import { addAbortListener } from "node:events";
import { Socket } from "node:net";
import { createInterface } from "node:readline";
import { execa } from "execa";
import { isTimeout } from "./inspection.js";
import { windowsSystemTool } from "./windows-tools.js";

/**
 * Resolves to the executable of a process owned by this account, to "" for any
 * other process, and to null when the helper cannot run on this computer.
 */
export type WindowsOwnerLookup = (
  pid: number,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<string | null>;

type Pending = { resolve: (image: string | null) => void; reject: (reason: Error) => void };
type Helper = { ask: (pid: number, signal: AbortSignal) => Promise<string | null>; retire(): void };

/**
 * PowerShell takes about a second to start, so keep one running and ask it about
 * each connection. Only the process is reused. Every lookup reads the owner again.
 */
export function createWindowsOwnerLookup(launch = launchWindowsOwnerHelper): WindowsOwnerLookup {
  let helper: Helper | undefined;
  let unavailable = false;

  function start(): Helper {
    const child = launch();
    const pending = new Map<string, Pending>();
    let nextId = 0;
    let answered = false;
    let retired = false;
    // The helper must not keep DiffOwl running, except while a lookup needs it.
    const hold = (needed: boolean) => {
      for (const handle of [child, child.stdin, child.stdout]) {
        if (!(handle === child || handle instanceof Socket)) continue;
        if (needed) handle.ref();
        else handle.unref();
      }
    };
    const self: Helper = {
      async ask(pid, signal) {
        const id = String(++nextId);
        let listener: Disposable | undefined;
        hold(true);
        try {
          return await new Promise<string | null>((resolve, reject) => {
            listener = addAbortListener(signal, () => reject(signal.reason));
            pending.set(id, { resolve, reject });
            child.stdin.write(`${id} ${pid}\n`);
          });
        } finally {
          listener?.[Symbol.dispose]();
          pending.delete(id);
          settle();
        }
      },
      // Take no new lookups, but let the others finish under their own deadlines.
      retire() {
        discard();
        settle();
      },
    };
    const discard = () => {
      retired = true;
      if (helper === self) helper = undefined;
    };
    const settle = () => {
      if (pending.size) return;
      hold(false);
      if (retired) child.kill();
    };
    // A write can fail when the helper exits. Its exit settles the lookups below.
    child.stdin.on("error", () => {});
    const lines = createInterface({ input: child.stdout });
    lines.on("error", () => {
      discard();
      child.kill();
    });
    lines.on("line", (line) => {
      const [, id, image] = /^(\d+) ([\w+/=]*)$/.exec(line) ?? [];
      if (id === undefined || image === undefined) return;
      answered = true;
      pending.get(id)?.resolve(Buffer.from(image, "base64").toString());
    });
    void child.then(() => {
      if (helper === self) helper = undefined;
      // A helper that never answered cannot start here, for example because
      // compiling is blocked. Any other exit is a failed lookup, and says nothing
      // about whether the next helper can run.
      const blocked = !answered && !retired;
      if (blocked) unavailable = true;
      for (const reply of pending.values()) {
        if (blocked) reply.resolve(null);
        else reply.reject(new Error("The Windows process owner helper stopped."));
      }
    });
    return self;
  }

  return async (pid, timeoutMs, signal) => {
    signal?.throwIfAborted();
    if (unavailable) return null;
    const current = (helper ??= start());
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      return await current.ask(pid, signal ? AbortSignal.any([signal, timeout]) : timeout);
    } catch (error) {
      // Replace a hung helper instead of asking it again. The caller's own deadline
      // covers more than this lookup, so it can expire first.
      if (error instanceof Error && isTimeout(error)) current.retire();
      throw error;
    }
  };
}

export const windowsProcessImage = createWindowsOwnerLookup();

export function launchWindowsOwnerHelper(script = windowsOwnerScript) {
  return launchOwnerHelper(windowsSystemTool("powershell"), [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ]);
}

/**
 * Start a program that answers "<id> <pid>" lines with "<id> <image>". The image is
 * Base64, because a Windows path can contain characters that end a line.
 */
export function launchOwnerHelper(command: string, args: string[]) {
  return execa(command, args, {
    // Windows cannot delete a directory that is a running process's working directory.
    ...(process.env["SystemRoot"] && { cwd: process.env["SystemRoot"] }),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    buffer: false,
    reject: false,
  });
}

// WMI's GetOwnerSid takes about 200 ms per call, so read the token directly.
// PROCESS_QUERY_LIMITED_INFORMATION is 0x1000 and TOKEN_QUERY is 8.
const source = `
  using System;
  using System.Runtime.InteropServices;
  using System.Security.Principal;
  using System.Text;
  public static class DiffOwlOwner {
    [DllImport("kernel32.dll")]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll")]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(
      IntPtr process, int flags, StringBuilder name, ref int size);
    public static string Image(int pid) {
      IntPtr process = OpenProcess(0x1000, false, pid), token = IntPtr.Zero;
      if (process == IntPtr.Zero) return "";
      try {
        if (!OpenProcessToken(process, 8, out token)) return "";
        using (var owner = new WindowsIdentity(token))
        using (var current = WindowsIdentity.GetCurrent()) {
          if (owner.User == null || !owner.User.Equals(current.User)) return "";
        }
        var name = new StringBuilder(32768);
        int size = name.Capacity;
        return QueryFullProcessImageName(process, 0, name, ref size) ? name.ToString() : "";
      } finally {
        if (token != IntPtr.Zero) CloseHandle(token);
        CloseHandle(process);
      }
    }
  }`;

// Reading ends when DiffOwl exits and closes the pipe, which also ends the helper.
export const windowsOwnerScript = `
  $ErrorActionPreference = 'Stop'
  Add-Type -TypeDefinition '${source}'
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    $id, $target = $line -split ' '
    $image = [System.Text.Encoding]::UTF8.GetBytes([DiffOwlOwner]::Image([int]$target))
    [Console]::Out.WriteLine($id + ' ' + [Convert]::ToBase64String($image))
  }`;
