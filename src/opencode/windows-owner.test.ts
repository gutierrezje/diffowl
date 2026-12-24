import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, realpath, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { listenerProcessId } from "./inspection.js";
import { defaultServerDependencies } from "./server.js";
import {
  createWindowsOwnerLookup,
  launchOwnerHelper,
  launchWindowsOwnerHelper,
  windowsOwnerScript,
} from "./windows-owner.js";

type Child = ReturnType<typeof launchOwnerHelper>;
const children: Child[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});

/** A lookup whose helper processes the test can stop. */
function lookupWith(launch: () => Child) {
  const launched = vi.fn(() => {
    const child = launch();
    children.push(child);
    return child;
  });
  return { lookup: createWindowsOwnerLookup(launched), launched };
}

// Stands in for PowerShell on every platform. It answers pid 1 slowly, never
// answers pid 2, exits on pid 3, refuses pid 4 and exits late on pid 5.
const standIn = `
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const [id, pid] = line.split(" ");
    const reply = () => console.log(id + " " + (pid === "4" ? "" : btoa("image-" + pid)));
    if (pid === "3") process.exit(1);
    if (pid === "5") return setTimeout(() => process.exit(1), 300);
    if (pid === "1") setTimeout(reply, 100);
    else if (pid !== "2") reply();
  });`;
const launchStandIn = () => launchOwnerHelper(process.execPath, ["-e", standIn]);

describe("Windows owner lookup", () => {
  it("matches overlapping replies to their lookups in one helper", async () => {
    const { lookup, launched } = lookupWith(launchStandIn);
    const pids = [1, 10, 4, 1, 11, 12];
    await expect(Promise.all(pids.map((pid) => lookup(pid, 10_000)))).resolves.toEqual([
      "image-1",
      "image-10",
      "",
      "image-1",
      "image-11",
      "image-12",
    ]);
    expect(launched).toHaveBeenCalledOnce();
  });

  it("asks again for a pid it has already answered", async () => {
    // Each answer differs, so a cached one would repeat.
    const counting = `let n = 0;
      require("node:readline").createInterface({ input: process.stdin })
        .on("line", (line) => console.log(line.split(" ")[0] + " " + btoa("image-" + ++n)));`;
    const { lookup } = lookupWith(() => launchOwnerHelper(process.execPath, ["-e", counting]));
    await expect(lookup(10, 10_000)).resolves.toBe("image-1");
    await expect(lookup(10, 10_000)).resolves.toBe("image-2");
  });

  it("rejects lookups when a working helper stops, then starts another", async () => {
    const { lookup, launched } = lookupWith(launchStandIn);
    await lookup(10, 10_000);
    const results = await Promise.allSettled([lookup(2, 10_000), lookup(3, 10_000)]);
    expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    await expect(lookup(11, 10_000)).resolves.toBe("image-11");
    expect(launched).toHaveBeenCalledTimes(2);
  });

  it("rejects lookups when the helper's output cannot be read", async () => {
    const { lookup, launched } = lookupWith(launchStandIn);
    await lookup(10, 10_000);
    const pending = lookup(2, 10_000);
    children[0]?.stdout.destroy(new Error("read failed"));
    await expect(pending).rejects.toThrow("helper stopped");
    await expect(lookup(11, 10_000)).resolves.toBe("image-11");
    expect(launched).toHaveBeenCalledTimes(2);
  });

  it("replaces a helper whose output fails as it exits before answering", async () => {
    const { lookup, launched } = lookupWith(launchStandIn);
    const pending = lookup(5, 10_000);
    const child = children[0];
    // The helper is already exiting, so there is nothing left to stop.
    if (child) vi.spyOn(child, "kill").mockReturnValue(false);
    child?.stdout.destroy(new Error("read failed"));
    await expect(pending).rejects.toThrow("helper stopped");
    await expect(lookup(11, 10_000)).resolves.toBe("image-11");
    expect(launched).toHaveBeenCalledTimes(2);
  });

  it("cancels one lookup without affecting the helper", async () => {
    const { lookup, launched } = lookupWith(launchStandIn);
    const caller = new AbortController();
    const reason = new Error("cancelled");
    const cancelled = lookup(2, 10_000, caller.signal);
    const other = lookup(1, 10_000);
    caller.abort(reason);
    await expect(cancelled).rejects.toBe(reason);
    await expect(other).resolves.toBe("image-1");
    await expect(lookup(10, 10_000, caller.signal)).rejects.toBe(reason);
    expect(launched).toHaveBeenCalledOnce();
  });

  // The connection's own deadline starts first, so it can expire before the lookup's.
  it.each([
    ["lookup", 50, undefined],
    ["connection", 10_000, 50],
  ])("replaces a helper that outlasts the %s deadline", async (_kind, timeoutMs, connectionMs) => {
    const { lookup, launched } = lookupWith(launchStandIn);
    await lookup(10, 10_000);
    const signal = connectionMs === undefined ? undefined : AbortSignal.timeout(connectionMs);
    await expect(lookup(2, timeoutMs, signal)).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(lookup(11, 10_000)).resolves.toBe("image-11");
    expect(launched).toHaveBeenCalledTimes(2);
  });

  it("lets other lookups finish when one deadline expires", async () => {
    const { lookup, launched } = lookupWith(launchStandIn);
    await lookup(10, 10_000);
    const expired = lookup(2, 20);
    const slow = lookup(1, 10_000);
    await expect(expired).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(slow).resolves.toBe("image-1");
    // The old helper is stopped once nothing waits for it.
    await children[0];
    await expect(lookup(11, 10_000)).resolves.toBe("image-11");
    expect(launched).toHaveBeenCalledTimes(2);
  });

  it("tries again after a helper hangs before its first answer", async () => {
    const { lookup, launched } = lookupWith(launchStandIn);
    const hung = await Promise.allSettled([lookup(2, 50), lookup(2, 50)]);
    expect(hung.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    await children[0];
    await expect(lookup(10, 10_000)).resolves.toBe("image-10");
    expect(launched).toHaveBeenCalledTimes(2);
  });

  it("keeps the replacement when a retired helper exits by itself", async () => {
    const { lookup, launched } = lookupWith(launchStandIn);
    const dying = expect(lookup(5, 10_000)).rejects.toThrow("helper stopped");
    await expect(lookup(2, 20)).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(lookup(10, 10_000)).resolves.toBe("image-10");
    await dying;
    await expect(lookup(11, 10_000)).resolves.toBe("image-11");
    expect(launched).toHaveBeenCalledTimes(2);
  });

  it("reports a helper that cannot start and does not retry it", async () => {
    const { lookup, launched } = lookupWith(() =>
      launchOwnerHelper(process.execPath, ["-e", "process.exit(1)"]),
    );
    await expect(lookup(10, 10_000)).resolves.toBeNull();
    await expect(lookup(10, 10_000)).resolves.toBeNull();
    expect(launched).toHaveBeenCalledOnce();
  });
});

describe.runIf(process.platform === "win32")("Windows owner helper", { timeout: 60_000 }, () => {
  it("returns only executables of running processes this account owns", async () => {
    const dir = await mkdtemp(join(tmpdir(), "diffowl-pāvel-\u2028-"));
    const program = join(dir, "ōwl.exe");
    await copyFile(process.execPath, program);
    const child = spawn(program, ["-e", "setInterval(() => {}, 1000)"]);
    const { lookup } = lookupWith(launchWindowsOwnerHelper);
    try {
      await once(child, "spawn");
      const pid = z.number().parse(child.pid);
      const image = z.string().parse(await lookup(pid, 30_000));
      // Windows reports the path as launched, which can use short names such as RUNNER~1.
      expect(await realpath(image)).toBe(await realpath(program));
      // The System process belongs to another account.
      await expect(lookup(4, 5000)).resolves.toBe("");
      child.kill();
      await once(child, "exit");
      await expect(lookup(pid, 5000)).resolves.toBe("");
    } finally {
      child.kill();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("refuses a process it can open when the owner differs", async () => {
    // Windows hides other accounts' processes, so change who we claim to be instead.
    const anonymous = windowsOwnerScript.replace("GetCurrent()", "GetAnonymous()");
    expect(anonymous).not.toBe(windowsOwnerScript);
    const { lookup } = lookupWith(() => launchWindowsOwnerHelper(anonymous));
    await expect(lookup(process.pid, 30_000)).resolves.toBe("");
  });

  it("exits when DiffOwl closes its input", async () => {
    const child = launchWindowsOwnerHelper();
    children.push(child);
    child.stdin.end();
    await expect(child).resolves.toMatchObject({ exitCode: 0 });
  });

  it.each(["helper", "fallback"])(
    "accepts only the pinned listener's own connection with the %s",
    async (kind) => {
      const blocked = () => launchOwnerHelper(process.execPath, ["-e", "process.exit(1)"]);
      const { lookup } = lookupWith(kind === "helper" ? launchWindowsOwnerHelper : blocked);
      const server = createServer();
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = z.object({ port: z.number() }).parse(server.address());
      const client = connect(port, "127.0.0.1");
      await once(client, "connect");
      const inspect = (pid: number | undefined, clientPort: number | undefined) =>
        listenerProcessId(
          port,
          "owner",
          { ...defaultServerDependencies, windowsProcessImage: lookup },
          undefined,
          { pid, ...(clientPort !== undefined && { clientPort }) },
        );
      try {
        await expect(inspect(undefined, client.localPort)).resolves.toBe(process.pid);
        await expect(inspect(process.pid, client.localPort)).resolves.toBe(process.pid);
        await expect(inspect(process.pid + 1, client.localPort)).resolves.toBeNull();
        await expect(inspect(undefined, 1)).resolves.toBeNull();
      } finally {
        client.destroy();
        server.close();
      }
    },
  );
});
