import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  findCodexModel,
  inspectCodexModelAvailability,
  resolveCodexModelAlias,
  type ModelListParams,
} from "./model-availability.js";
import { gptModelLineVersion, compareModelVersions, isModelLine } from "../review/model-lines.js";
import { readCodexRequestLog } from "./test-support.js";

function entry(model: string, hidden = false) {
  return { id: model, model, hidden, supportedReasoningEfforts: [] };
}

describe("Codex model lines", () => {
  it("keeps explicit IDs pinned and recognizes new lowercase lines", () => {
    expect(["luna", "sol", "astra", "comet"].map(isModelLine)).toEqual([true, true, true, true]);
    expect(
      ["o3", "o1", "gpt-6-luna", "gpt-5-codex", "gpt-6.2-astra-20261201"].map(isModelLine),
    ).toEqual([false, false, false, false, false]);
  });

  it("accepts only unqualified stable versions of the requested line", () => {
    expect(gptModelLineVersion("gpt-6.10-luna", "luna")).toEqual([6n, 10n]);
    for (const model of [
      "gpt-6-sol",
      "gpt-6-luna-preview",
      "gpt-6-luna-20261201",
      "gpt-6-luna.1",
      "gpt-06-luna",
      "gpt-6.01-luna",
    ]) {
      expect(gptModelLineVersion(model, "luna")).toBeNull();
    }
    expect(compareModelVersions([6n, 10n], [6n, 9n])).toBe(1);
    expect(compareModelVersions([6n], [6n, 0n])).toBe(0);
    expect(compareModelVersions([9007199254740993n], [9007199254740992n])).toBe(1);
  });

  it("chooses the newest visible matching line across all pages for generated catalogs", async () => {
    for (let seed = 0; seed < 100; seed++) {
      const line = seed % 2 === 0 ? "luna" : "comet";
      const versions = Array.from({ length: 7 }, (_, index) => ({
        major: ((seed * 7 + index * 3) % 11) + 1,
        minor: ((seed * 13 + index * 7) % 17) + 1,
      }));
      const expected = [...versions].sort((a, b) => b.major - a.major || b.minor - a.minor)[0]!;
      const rows = [
        ...versions.map(({ major, minor }) => entry(`gpt-${major}.${minor}-${line}`)),
        entry(`gpt-999-${line}`, true),
        entry("gpt-999-sol"),
        entry(`gpt-999-${line}-preview`),
      ];
      const pages = [rows.slice(0, 3), rows.slice(3, 6), rows.slice(6)];
      const calls: ModelListParams[] = [];
      const result = await resolveCodexModelAlias(line, async (params) => {
        calls.push(params);
        const index = params.cursor === undefined ? 0 : Number(params.cursor);
        return {
          data: pages[index] ?? [],
          nextCursor: index + 1 < pages.length ? `${index + 1}` : null,
        };
      });
      expect(result).toMatchObject({
        kind: "resolved",
        model: `gpt-${expected.major}.${expected.minor}-${line}`,
      });
      expect(calls).toEqual([
        { includeHidden: false, limit: 100 },
        { includeHidden: false, limit: 100, cursor: "1" },
        { includeHidden: false, limit: 100, cursor: "2" },
      ]);
    }
  });

  it("rejects ties and missing lines, and preserves an advertised native alias", async () => {
    const resolve = (rows: ReturnType<typeof entry>[]) =>
      resolveCodexModelAlias("luna", async () => ({ data: rows, nextCursor: null }));
    await expect(resolve([entry("gpt-6-luna"), entry("gpt-6.0-luna")])).resolves.toEqual({
      kind: "ambiguous",
    });
    await expect(resolve([entry("gpt-7-sol"), entry("gpt-8-luna", true)])).resolves.toEqual({
      kind: "unavailable",
    });
    await expect(resolve([entry("gpt-6-luna"), entry("luna")])).resolves.toMatchObject({
      kind: "resolved",
      model: "luna",
    });
    await expect(resolve([{ ...entry("gpt-6-luna"), id: "luna" }])).resolves.toMatchObject({
      kind: "resolved",
      model: "luna",
    });
    await expect(resolve([{ ...entry("gpt-6-luna"), id: "luna" }, entry("luna")])).resolves.toEqual(
      { kind: "ambiguous" },
    );
    await expect(
      resolve([entry("gpt-6-luna"), entry("gpt-6.0-luna"), entry("gpt-7-luna")]),
    ).resolves.toMatchObject({ kind: "resolved", model: "gpt-7-luna" });
  });

  it("fails closed on malformed visibility or repeated pagination cursors", async () => {
    await expect(
      resolveCodexModelAlias("luna", async () => ({
        data: [{ model: "gpt-6-luna" }],
        nextCursor: null,
      })),
    ).rejects.toThrow("model/list model or visibility");
    await expect(
      resolveCodexModelAlias("luna", async () => ({
        data: [entry("gpt-6-luna")],
        nextCursor: "again",
      })),
    ).rejects.toThrow("model/list.nextCursor");
  });

  it("looks up explicit pins in the hidden catalog", async () => {
    const calls: ModelListParams[] = [];
    const result = await findCodexModel("gpt-6.1-luna", async (params) => {
      calls.push(params);
      return { data: [entry("gpt-6.1-luna", true)], nextCursor: null };
    });
    expect(result).toEqual(entry("gpt-6.1-luna", true));
    expect(calls).toEqual([{ includeHidden: true, limit: 100 }]);
  });
});

// macOS can hold the first launch of a new executable for seconds before it runs.
describe("inspectCodexModelAvailability", { timeout: 20_000 }, () => {
  it("uses the configured executable and checks visible aliases and hidden pins", async () => {
    const directory = await mkdtemp(join(tmpdir(), "diffowl-codex-catalog-"));
    const executable = join(directory, "codex.mjs");
    const log = join(directory, "requests.jsonl");
    const fixture = new URL("./fixtures/mock-app-server.mjs", import.meta.url).href;
    try {
      await writeFile(executable, `#!${process.execPath}\nimport ${JSON.stringify(fixture)};\n`, {
        mode: 0o755,
      });
      vi.stubEnv("DIFFOWL_CODEX_EXECUTABLE", executable);
      vi.stubEnv("MOCK_APP_SERVER_MODE", "catalog-inspect");
      vi.stubEnv("MOCK_APP_SERVER_REQUEST_LOG", log);
      vi.stubEnv(
        "MOCK_APP_SERVER_CATALOG",
        JSON.stringify([[entry("gpt-6-luna"), entry("gpt-6.1-luna", true)], [entry("gpt-7-sol")]]),
      );
      await expect(inspectCodexModelAvailability("luna")).resolves.toBe("available");
      await expect(inspectCodexModelAvailability("gpt-6.1-luna")).resolves.toBe("available");
      await expect(inspectCodexModelAvailability("astra")).resolves.toBe("not-advertised");
      vi.stubEnv(
        "MOCK_APP_SERVER_CATALOG",
        JSON.stringify([[entry("gpt-6-luna"), entry("gpt-6.0-luna")]]),
      );
      await expect(inspectCodexModelAvailability("luna")).resolves.toBe("ambiguous");
      const requests = await readCodexRequestLog(log);
      expect(
        requests.filter(({ method }) => method === "model/list").map(({ params }) => params),
      ).toEqual([
        { includeHidden: false, limit: 100 },
        { includeHidden: false, limit: 100, cursor: "page-1" },
        { includeHidden: true, limit: 100 },
        { includeHidden: false, limit: 100 },
        { includeHidden: false, limit: 100, cursor: "page-1" },
        { includeHidden: false, limit: 100 },
      ]);
      expect(
        requests.some(({ method }) => method === "thread/start" || method === "turn/start"),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports an available model when Codex takes seconds to start", async () => {
    const directory = await mkdtemp(join(tmpdir(), "diffowl-codex-slow-"));
    const executable = join(directory, "codex.mjs");
    const fixture = new URL("./fixtures/mock-app-server.mjs", import.meta.url).href;
    try {
      await writeFile(
        executable,
        `#!${process.execPath}\nawait new Promise((resolve) => setTimeout(resolve, 3_000));\nawait import(${JSON.stringify(fixture)});\n`,
        { mode: 0o755 },
      );
      vi.stubEnv("DIFFOWL_CODEX_EXECUTABLE", executable);
      vi.stubEnv("MOCK_APP_SERVER_MODE", "catalog-inspect");
      vi.stubEnv("MOCK_APP_SERVER_CATALOG", JSON.stringify([[entry("gpt-6-luna")]]));
      await expect(inspectCodexModelAvailability("luna")).resolves.toBe("available");
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("gives up on a Codex process that never replies", async () => {
    const directory = await mkdtemp(join(tmpdir(), "diffowl-codex-hung-"));
    const executable = join(directory, "codex.mjs");
    // Reach the deadline quickly instead of waiting it out.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => timeout(Math.min(ms, 200)));
    try {
      await writeFile(executable, `#!${process.execPath}\nsetInterval(() => {}, 1_000);\n`, {
        mode: 0o755,
      });
      vi.stubEnv("DIFFOWL_CODEX_EXECUTABLE", executable);
      await expect(inspectCodexModelAvailability("luna")).resolves.toBe("unverified");
    } finally {
      timeoutSpy.mockRestore();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
