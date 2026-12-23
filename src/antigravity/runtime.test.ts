import { describe, expect, it } from "vitest";
import { antigravityEnvironment, runCommand } from "./runtime.js";

describe.skipIf(process.platform === "win32")("streamed Antigravity commands", () => {
  const run = (script: string, onLine: (line: string) => Promise<void>) =>
    runCommand(
      { executable: process.execPath },
      ["-e", script],
      process.cwd(),
      antigravityEnvironment(),
      AbortSignal.timeout(5_000),
      undefined,
      onLine,
    );

  it("delivers complete UTF-8 lines across chunks and accepts an unterminated last line", async () => {
    const lines: string[] = [];
    const result = await run(
      `process.stdout.write(Buffer.from([0xf0, 0x9f]));
       setTimeout(() => {
         process.stdout.write(Buffer.from([0x90, 0xa5, 13, 10, 10]));
         process.stdout.write("last");
       }, 20);`,
      async (line) => {
        lines.push(line);
      },
    );
    expect(result.failed).toBe(false);
    expect(lines).toEqual(["🐥", "last"]);
    expect(result.stdout).toBe("");
  });

  it("bounds output even when the child never terminates a line", async () => {
    await expect(
      run(
        "process.stdout.write(Buffer.alloc(8_000_001, 120)); setInterval(() => {}, 1000);",
        async () => {
          throw new Error("Unexpected line.");
        },
      ),
    ).rejects.toThrow("streamed output limit");
  });

  it("aborts when a descendant keeps stdout open after the command exits", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    let timer: NodeJS.Timeout | undefined;
    try {
      await expect(
        runCommand(
          { executable: process.execPath },
          [
            "-e",
            `(async () => {
              const { execa } = await import("execa");
              const child = execa(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
                stdio: ["ignore", "inherit", "ignore"], cleanup: false, reject: false,
              });
              void child.catch(() => {});
              child.unref();
              console.log("ready");
            })();`,
          ],
          process.cwd(),
          antigravityEnvironment(),
          AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]),
          undefined,
          async (line) => {
            if (line === "ready") timer = setTimeout(() => controller.abort(reason), 150);
          },
        ),
      ).rejects.toBe(reason);
    } finally {
      clearTimeout(timer);
      controller.abort(reason);
    }
  });
});
