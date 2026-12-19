import { describe, expect, it, vi } from "vitest";
import { windowsOpenCodeExecutable } from "./windows-tools.js";

describe("Windows OpenCode executables", () => {
  it.each([
    [
      "global",
      "C:\\node\\opencode.cmd",
      "C:\\node\\node_modules\\opencode-ai\\bin\\opencode.exe",
      "C:\\node\\node_modules\\@opencode\\cli\\bin\\opencode.exe",
    ],
    [
      "local",
      "C:\\project\\node_modules\\.bin\\opencode.cmd",
      "C:\\project\\node_modules\\opencode-ai\\bin\\opencode.exe",
      "C:\\project\\node_modules\\@opencode\\cli\\bin\\opencode.exe",
    ],
    [
      "global .bin",
      "C:\\tools\\.bin\\opencode.cmd",
      "C:\\tools\\.bin\\node_modules\\opencode-ai\\bin\\opencode.exe",
      "C:\\tools\\.bin\\node_modules\\@opencode\\cli\\bin\\opencode.exe",
    ],
  ])("resolves the correct packages for a %s shim", async (_layout, shim, v1, v2) => {
    const canAccess = vi.fn<(path: string) => Promise<void>>().mockResolvedValue(undefined);

    await expect(windowsOpenCodeExecutable(shim, canAccess, undefined, "v1")).resolves.toBe(v1);
    await expect(windowsOpenCodeExecutable(shim, canAccess, undefined, "v2")).resolves.toBe(v2);
    await expect(windowsOpenCodeExecutable(shim, canAccess)).resolves.toBe(v2);
    expect(canAccess).toHaveBeenNthCalledWith(1, v1);
    expect(canAccess).toHaveBeenNthCalledWith(2, v2);
    expect(canAccess).toHaveBeenNthCalledWith(3, v2);
  });

  it.each(["nested", "hoisted", "linked"])(
    "handles a %s Windows platform package in an older v1 install",
    async (kind) => {
      const modules = "C:\\node\\node_modules";
      const launcher = modules + "\\opencode-ai\\bin\\opencode";
      const realModules =
        kind === "linked" ? modules + "\\.pnpm\\opencode-ai@1.2.1\\node_modules" : modules;
      const prefix = kind === "nested" ? realModules + "\\opencode-ai\\node_modules" : realModules;
      const image = prefix + "\\opencode-windows-" + process.arch + "\\bin\\opencode.exe";
      const access = async (path: string) => {
        const baseline = modules + "\\opencode-windows-x64-baseline\\bin\\opencode.exe";
        if (path !== image && path !== launcher && !(kind === "nested" && path === baseline))
          throw new Error("not found");
      };
      await expect(
        windowsOpenCodeExecutable(
          "C:\\node\\opencode.cmd",
          access,
          undefined,
          "v1",
          async (path) => {
            expect(path).toBe(launcher);
            return realModules + "\\opencode-ai\\bin\\opencode";
          },
        ),
      ).resolves.toBe(image);
    },
  );

  it("uses the linked workspace's hoisted package even when the shim has its own copy", async () => {
    const binary = `node_modules\\opencode-windows-${process.arch}\\bin\\opencode.exe`;
    const files = new Set([
      "C:\\node\\node_modules\\opencode-ai\\bin\\opencode",
      "C:\\node\\" + binary,
      "D:\\repo\\" + binary,
    ]);
    const access = async (path: string) => {
      if (!files.has(path)) throw new Error("not found");
    };
    const resolve = async () => "D:\\repo\\packages\\opencode-ai\\bin\\opencode";
    await expect(
      windowsOpenCodeExecutable("C:\\node\\opencode.cmd", access, undefined, "v1", resolve),
    ).resolves.toBe("D:\\repo\\" + binary);
    files.delete("D:\\repo\\" + binary);
    await expect(
      windowsOpenCodeExecutable("C:\\node\\opencode.cmd", access, undefined, "v1", resolve),
    ).rejects.toThrow("Reinstall opencode-ai");
  });

  it("does not fall back to the other version when the package is missing", async () => {
    const shim = "C:\\node\\opencode.cmd";
    const canAccess = vi
      .fn<(path: string) => Promise<void>>()
      .mockRejectedValue(new Error("missing"));

    await expect(windowsOpenCodeExecutable(shim, canAccess)).rejects.toThrow(
      "Reinstall @opencode/cli",
    );
    await expect(windowsOpenCodeExecutable(shim, canAccess, undefined, "v1")).rejects.toThrow(
      "Reinstall opencode-ai",
    );
    expect(canAccess).toHaveBeenCalledTimes(3);
    expect(canAccess).toHaveBeenNthCalledWith(
      3,
      "C:\\node\\node_modules\\opencode-ai\\bin\\opencode",
    );
    expect(canAccess).toHaveBeenNthCalledWith(
      1,
      "C:\\node\\node_modules\\@opencode\\cli\\bin\\opencode.exe",
    );
    expect(canAccess).toHaveBeenNthCalledWith(
      2,
      "C:\\node\\node_modules\\opencode-ai\\bin\\opencode.exe",
    );
  });

  it("keeps a native executable and honors cancellation during a shim lookup", async () => {
    const canAccess = vi.fn<(path: string) => Promise<void>>().mockResolvedValue(undefined);
    const executable = "C:\\bin\\opencode.exe";
    await expect(windowsOpenCodeExecutable(executable, canAccess, undefined, "v1")).resolves.toBe(
      executable,
    );
    expect(canAccess).not.toHaveBeenCalled();

    const controller = new AbortController();
    const reason = new Error("cancelled");
    canAccess.mockImplementation(async () => controller.abort(reason));
    await expect(
      windowsOpenCodeExecutable("C:\\node\\opencode.cmd", canAccess, controller.signal, "v1"),
    ).rejects.toBe(reason);
  });
});
