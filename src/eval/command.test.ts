import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { DiffOwlConfig } from "../config.js";
import { loadEvalCorpus } from "./corpus.js";
import { buildV1BaselineDocument } from "./fixtures/v1-baseline.js";
import {
  parseEvalCliOptions,
  runEvalCommand,
  selectEvalCases,
  type EvalCommandDependencies,
  type EvalCommandSpinner,
  type RawEvalCliOptions,
} from "./command.js";
import {
  parseEvalOutputFormat,
  parseEvalReportMode,
  parseEvalTrials,
  resolveEvalCorpusDir,
  resolveEvalOutDir,
} from "./command-types.js";
import { parseEvalJson } from "./json-types.js";
import { parseEvalResultsDocument } from "./report-types.js";
import type { EvalCaseRunResult, EvalTrialResult } from "./runner-types.js";
import type { ReviewFinding } from "../review/types.js";

const corpusDir = join(import.meta.dirname, "../../eval/corpus");

const baseConfig: DiffOwlConfig = {
  server: { port: 4096, auto_start: false },
  context: { depth: "default" },
  retention: { hook_log_kb: 1024, failed_execution_days: 14, failed_execution_limit: 200 },
  gate: { fail_on_findings: false },
  publish: { attribution: true },
  timeout: 300,
  min_confidence: "medium",
  include: ["**/*"],
  exclude: [],
  rules: [],
  focus: [],
  skip_doc_only: false,
  verbose: false,
};

function makeFinding(file: string, line: number, title: string): ReviewFinding {
  return {
    severity: "warning",
    file,
    line,
    title,
    body: "Details",
    confidence: "high",
  };
}

function makeTrial(caseId: string, findings: ReviewFinding[], trial = 0): EvalTrialResult {
  return {
    caseId,
    trial,
    mode: "diffowl",
    findings,
    timings: [],
    sessionId: "session",
    summary: "",
    diagnostics: [],
    durationMs: 1000,
  };
}

function makeRun(caseId: string, findings: ReviewFinding[]): EvalCaseRunResult {
  return {
    caseId,
    mode: "diffowl",
    trials: [makeTrial(caseId, findings)],
  };
}

function noopSpinner(): EvalCommandSpinner {
  return {
    start: () => {},
    update: () => {},
    succeed: () => {},
    fail: () => {},
  };
}

describe("eval command parsing", () => {
  it("parses defaults relative to cwd", () => {
    const cwd = "/repo";
    const options = parseEvalCliOptions(cwd, {});
    expect(options.corpusDir).toBe(join(cwd, "eval/corpus"));
    expect(options.trials).toBe(1);
    expect(options.mode).toBe("diffowl");
    expect(options.format).toBe("text");
    expect(options.caseIds).toEqual([]);
    expect(options).not.toHaveProperty("focus");
  });

  it("parses repeated review focus overrides", () => {
    expect(parseEvalCliOptions("/repo", { focus: ["security", "ui"] }).focus).toEqual([
      "security",
      "ui",
    ]);
    expect(() => parseEvalCliOptions("/repo", { focus: ["style"] })).toThrow();
    expect(() => parseEvalCliOptions("/repo", { focus: ["security", "security"] })).toThrow(
      "must not repeat a focus",
    );
  });

  it("parses the backend and rejects an unknown one", () => {
    expect(parseEvalCliOptions("/repo", {})).not.toHaveProperty("backend");
    expect(parseEvalCliOptions("/repo", { backend: "codex" }).backend).toBe("codex");
    expect(() => parseEvalCliOptions("/repo", { backend: "copilot" })).toThrow();
    // An empty value must not fall back to OpenCode.
    expect(() => parseEvalCliOptions("/repo", { backend: "" })).toThrow();
  });

  it("accepts the baseline arm on any backend", () => {
    for (const mode of ["baseline", "both"]) {
      expect(parseEvalCliOptions("/repo", { backend: "codex", mode })).toMatchObject({
        backend: "codex",
        mode,
      });
    }
  });

  it("resolves corpus and output directories", () => {
    // Resolved directories are platform-native filesystem paths; build the
    // expected values with join() so Windows separators compare equal.
    expect(resolveEvalCorpusDir("/repo", "custom/corpus")).toBe(join("/repo", "custom/corpus"));
    expect(resolveEvalOutDir("/repo", undefined, "2026-06-29T00-00-00-000Z")).toBe(
      join("/repo", "eval", "results", "2026-06-29T00-00-00-000Z"),
    );
    expect(resolveEvalOutDir("/repo", "out/run", "ignored")).toBe(join("/repo", "out/run"));
  });

  it("rejects invalid mode, trials, and format", () => {
    expect(() => parseEvalReportMode("invalid")).toThrow(/Invalid eval mode/);
    expect(() => parseEvalTrials("0")).toThrow(/Invalid trial count/);
    expect(() => parseEvalOutputFormat("yaml")).toThrow(/Invalid output format/);
  });
});

describe("selectEvalCases", () => {
  it("refuses to run a suite that has no cases yet", () => {
    expect(() => selectEvalCases({ dir: "history", version: "empty", cases: [] }, [])).toThrow(
      /No eval cases found under history/,
    );
  });

  it("returns all cases when no ids are provided", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    expect(selectEvalCases(corpus, [])).toHaveLength(corpus.cases.length);
  });

  it("filters to requested ids and rejects unknown ids", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    const selected = selectEvalCases(corpus, ["missing-validation"]);
    expect(selected).toHaveLength(1);
    expect(selected[0]?.id).toBe("missing-validation");
    expect(() => selectEvalCases(corpus, ["does-not-exist"])).toThrow(/Unknown eval case/);
  });
});

describe("runEvalCommand", () => {
  it("reports text-mode command failures through the spinner once", async () => {
    const stderr: string[] = [];
    const failures: string[] = [];

    const exitCode = await runEvalCommand(
      {
        corpus: corpusDir,
      },
      {
        cwd: () => "/repo",
        now: () => new Date("2026-06-29T12:00:00.000Z"),
        loadCorpus: async () => {
          throw new Error("corpus unavailable");
        },
        stderrWrite: (chunk) => {
          stderr.push(chunk);
        },
        createSpinner: () => ({
          start: () => {},
          update: () => {},
          succeed: () => {},
          fail: (text) => {
            failures.push(text);
          },
        }),
      },
    );

    expect(exitCode).toBe(1);
    expect(failures).toEqual(["corpus unavailable"]);
    expect(stderr.join("")).not.toContain("corpus unavailable");
  });

  it("writes text results and exits 0 without gates", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    const bugCase = corpus.cases.find((entry) => entry.id === "missing-validation");
    expect(bugCase).toBeDefined();

    const outDir = await mkdtemp(join(tmpdir(), "diffowl-eval-command-"));
    const stdout: string[] = [];
    const writeResults = vi.fn(async () => ({
      jsonPath: join(outDir, "eval-results.json"),
      metricsPath: join(outDir, "eval-metrics.json"),
      summaryPath: join(outDir, "eval-summary.md"),
    }));

    const deps: Partial<EvalCommandDependencies> = {
      cwd: () => "/repo",
      now: () => new Date("2026-06-29T12:00:00.000Z"),
      loadCorpus: async () => corpus,
      loadConfig: async () => baseConfig,
      runCase: async (evalCase) =>
        makeRun(evalCase.id, [makeFinding("src/user.ts", 4, "Empty id accepted")]),
      readDiffOwlVersion: async () => "0.3.1",
      getBackendVersion: async () => null,
      writeResults,
      stdoutWrite: (chunk) => {
        stdout.push(chunk);
      },
      stderrWrite: () => {},
      createSpinner: noopSpinner,
    };

    const exitCode = await runEvalCommand(
      {
        corpus: corpusDir,
        case: ["missing-validation"],
        out: outDir,
      },
      deps,
    );

    expect(exitCode).toBe(0);
    expect(writeResults).toHaveBeenCalledOnce();
    expect(stdout.join("")).toContain("eval-metrics.json");
    expect(stdout.join("")).toContain("eval-results.json");
  });

  it("records the selected backend and its version", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    const stdout: string[] = [];
    const getBackendVersion = vi.fn(async () => "0.177.3");

    const exitCode = await runEvalCommand(
      {
        corpus: corpusDir,
        case: ["missing-validation"],
        backend: "codex",
        model: "gpt-5.4",
        format: "json",
      },
      {
        cwd: () => "/repo",
        now: () => new Date("2026-06-29T12:00:00.000Z"),
        loadCorpus: async () => corpus,
        loadConfig: async () => baseConfig,
        runCase: async (evalCase, options) => {
          expect(options?.backend).toBe("codex");
          return makeRun(evalCase.id, []);
        },
        readDiffOwlVersion: async () => "0.3.1",
        getBackendVersion,
        stdoutWrite: (chunk) => {
          stdout.push(chunk);
        },
        stderrWrite: () => {},
      },
    );

    expect(exitCode).toBe(0);
    expect(getBackendVersion).toHaveBeenCalledExactlyOnceWith("codex");
    expect(parseEvalResultsDocument(parseEvalJson(stdout.join(""))).manifest).toMatchObject({
      backend: "codex",
      backend_version: "0.177.3",
      opencode_version: null,
      model: "gpt-5.4",
    });
  });

  it("rejects a backend without a model before running any case", async () => {
    const previous = process.env["DIFFOWL_EVAL_MODEL"];
    delete process.env["DIFFOWL_EVAL_MODEL"];
    const corpus = await loadEvalCorpus(corpusDir);
    const runCase = vi.fn();
    const stderr: string[] = [];

    try {
      const exitCode = await runEvalCommand(
        { corpus: corpusDir, case: ["missing-validation"], backend: "codex", format: "json" },
        {
          cwd: () => "/repo",
          loadCorpus: async () => corpus,
          loadConfig: async () => baseConfig,
          runCase,
          stdoutWrite: () => {},
          stderrWrite: (chunk) => {
            stderr.push(chunk);
          },
        },
      );

      expect(exitCode).toBe(1);
      expect(runCase).not.toHaveBeenCalled();
      expect(stderr.join("")).toContain("Eval backend codex needs a model");
    } finally {
      if (previous !== undefined) {
        process.env["DIFFOWL_EVAL_MODEL"] = previous;
      }
    }
  });

  it("prints json to stdout without writing files", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    const cleanCase = corpus.cases.find((entry) => entry.id === "harmless-trim");
    expect(cleanCase).toBeDefined();

    const stdout: string[] = [];
    const writeResults = vi.fn();

    const exitCode = await runEvalCommand(
      {
        corpus: corpusDir,
        case: ["harmless-trim"],
        format: "json",
      },
      {
        cwd: () => "/repo",
        now: () => new Date("2026-06-29T12:00:00.000Z"),
        loadCorpus: async () => corpus,
        loadConfig: async () => baseConfig,
        runCase: async (evalCase) => makeRun(evalCase.id, []),
        readDiffOwlVersion: async () => "0.3.1",
        getBackendVersion: async () => null,
        writeResults,
        stdoutWrite: (chunk) => {
          stdout.push(chunk);
        },
        stderrWrite: () => {},
        createSpinner: noopSpinner,
      },
    );

    expect(exitCode).toBe(0);
    expect(writeResults).not.toHaveBeenCalled();
    const document = parseEvalResultsDocument(parseEvalJson(stdout.join("")));
    expect(document.cases).toHaveLength(1);
    expect(document.cases[0]?.id).toBe("harmless-trim");
  });

  it("returns 1 when gates fail", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    const gatePath = join(import.meta.dirname, "../../eval/gates/default.json");
    const outDir = await mkdtemp(join(tmpdir(), "diffowl-eval-gates-"));
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await runEvalCommand(
      {
        corpus: corpusDir,
        case: ["missing-validation"],
        gate: gatePath,
        out: outDir,
      },
      {
        cwd: () => "/repo",
        now: () => new Date("2026-06-29T12:00:00.000Z"),
        loadCorpus: async () => corpus,
        loadConfig: async () => baseConfig,
        runCase: async (evalCase) => makeRun(evalCase.id, []),
        readDiffOwlVersion: async () => "0.3.1",
        getBackendVersion: async () => null,
        writeResults: async (targetDir) => {
          await mkdir(targetDir, { recursive: true });
          return {
            jsonPath: join(targetDir, "eval-results.json"),
            metricsPath: join(targetDir, "eval-metrics.json"),
            summaryPath: join(targetDir, "eval-summary.md"),
          };
        },
        stdoutWrite: (chunk) => {
          stdout.push(chunk);
        },
        stderrWrite: (chunk) => {
          stderr.push(chunk);
        },
        createSpinner: noopSpinner,
      },
    );

    expect(exitCode).toBe(1);
    expect(stdout.join("")).toContain("Gates failed");
    expect(stdout.join("")).toContain("recall on must_detect cases");
    expect(stderr.join("")).not.toContain("recall on must_detect cases");
  });

  it("leaves failed trials out of the metrics and fails the gates", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "diffowl-eval-errors-"));
    const gatePath = join(outDir, "gate.json");
    await writeFile(gatePath, JSON.stringify({ min_precision: 0.7 }), "utf8");
    const stdout: string[] = [];
    const corpus = await loadEvalCorpus(corpusDir);
    const failed = (caseId: string, trial: number) => ({
      ...makeTrial(caseId, [], trial),
      error: "quota exceeded",
    });

    const exitCode = await runEvalCommand(
      {
        corpus: corpusDir,
        case: ["harmless-trim", "repeated-clean", "missing-validation"],
        trials: "2",
        gate: gatePath,
        format: "json",
      },
      {
        cwd: () => "/repo",
        now: () => new Date("2026-06-29T12:00:00.000Z"),
        loadCorpus: async () => corpus,
        loadConfig: async () => baseConfig,
        runCase: async (evalCase) => {
          // One clean case never runs, the other reports a finding, and the bug is found once.
          const finding =
            evalCase.id === "missing-validation"
              ? makeFinding("src/user.ts", 3, "Accepts an empty id")
              : makeFinding("README.md", 1, "Noise");
          const first =
            evalCase.id === "harmless-trim"
              ? failed(evalCase.id, 0)
              : makeTrial(evalCase.id, [finding], 0);
          return { caseId: evalCase.id, mode: "diffowl", trials: [first, failed(evalCase.id, 1)] };
        },
        readDiffOwlVersion: async () => "0.3.1",
        getBackendVersion: async () => null,
        stdoutWrite: (chunk) => stdout.push(chunk),
        stderrWrite: () => {},
        createSpinner: noopSpinner,
      },
    );

    const document = parseEvalResultsDocument(parseEvalJson(stdout.join("")));
    const metrics = (id: string) =>
      document.cases.find((entry) => entry.id === id)?.diffowl?.metrics;
    expect(metrics("missing-validation")?.recall?.values).toEqual([1]);
    expect(metrics("harmless-trim")).toMatchObject({
      precision: null,
      repeatedFpRate: null,
      emptyOnCleanRate: null,
    });
    expect(document.aggregate.diffowl).toMatchObject({
      precision: { values: [1, 0] },
      emptyOnCleanRate: 0,
    });
    expect(document.gates?.failures).toContain(
      "4 trials failed to run: harmless-trim, missing-validation, repeated-clean",
    );
    expect(exitCode).toBe(1);
  });

  const preflightCases: Array<{ name: string; options: RawEvalCliOptions; message: string }> = [
    { name: "a missing gate file", options: { gate: "missing.json" }, message: "ENOENT" },
    { name: "an invalid gate file", options: { gate: "bad.json" }, message: "min_precision" },
    { name: "a missing reference", options: { compare: "missing.json" }, message: "ENOENT" },
    {
      name: "a reference for other cases",
      options: { compare: "reference.json", case: ["missing-validation"] },
      message: "Case count mismatch",
    },
    {
      name: "a reference for another corpus",
      options: { compare: "old-corpus.json" },
      message: "Corpus version mismatch",
    },
    {
      name: "a comparison without DiffOwl results",
      options: { compare: "reference.json", mode: "baseline" },
      message: "--mode baseline",
    },
  ];
  it.each(preflightCases)("rejects $name before any review runs", async ({ options, message }) => {
    const dir = await mkdtemp(join(tmpdir(), "diffowl-eval-preflight-"));
    const reference = await buildV1BaselineDocument();
    const old = { ...reference, manifest: { ...reference.manifest, corpus_version: "old" } };
    await writeFile(join(dir, "bad.json"), JSON.stringify({ min_precision: "high" }), "utf8");
    await writeFile(join(dir, "reference.json"), JSON.stringify(reference), "utf8");
    await writeFile(join(dir, "old-corpus.json"), JSON.stringify(old), "utf8");
    const corpus = await loadEvalCorpus(corpusDir);
    const runCase = vi.fn(async (evalCase: { id: string }) => makeRun(evalCase.id, []));
    const fail = vi.fn();
    const rawOptions: RawEvalCliOptions = { ...options, corpus: corpusDir, out: dir };
    if (options.gate) rawOptions.gate = join(dir, options.gate);
    if (options.compare) rawOptions.compare = join(dir, options.compare);

    const exitCode = await runEvalCommand(rawOptions, {
      cwd: () => "/repo",
      now: () => new Date("2026-06-29T12:00:00.000Z"),
      loadCorpus: async () => corpus,
      loadConfig: async () => baseConfig,
      runCase,
      readDiffOwlVersion: async () => "0.3.1",
      getBackendVersion: async () => null,
      stdoutWrite: () => {},
      stderrWrite: () => {},
      createSpinner: () => ({ ...noopSpinner(), fail }),
    });

    expect(exitCode).toBe(1);
    expect(fail).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(runCase).not.toHaveBeenCalled();
  });

  it("reports regressions without failing unless --fail-on-regression is set", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    const reference = await buildV1BaselineDocument();
    const baselineDir = await mkdtemp(join(tmpdir(), "diffowl-eval-baseline-"));
    const baselinePath = join(baselineDir, "eval-results.json");
    const outDir = await mkdtemp(join(tmpdir(), "diffowl-eval-out-"));
    await writeFile(baselinePath, `${JSON.stringify(reference, null, 2)}\n`, "utf8");
    const referenceRuns = new Map(reference.cases.map((entry) => [entry.id, entry.diffowl!.run]));

    const stderr: string[] = [];
    const writeResults = vi.fn(async (targetDir: string) => {
      await mkdir(targetDir, { recursive: true });
      return {
        jsonPath: join(targetDir, "eval-results.json"),
        metricsPath: join(targetDir, "eval-metrics.json"),
        summaryPath: join(targetDir, "eval-summary.md"),
      };
    });
    const deps: Partial<EvalCommandDependencies> = {
      cwd: () => "/repo",
      now: () => new Date("2026-06-29T12:00:00.000Z"),
      loadCorpus: async () => corpus,
      loadConfig: async () => baseConfig,
      runCase: async (evalCase) => {
        if (evalCase.id === "missing-validation") {
          return {
            caseId: evalCase.id,
            mode: "diffowl",
            trials: [0, 1, 2].map((trial) => ({
              caseId: evalCase.id,
              trial,
              mode: "diffowl" as const,
              findings: [],
              timings: [],
              sessionId: "session",
              summary: "",
              diagnostics: [],
              durationMs: 1000,
            })),
          };
        }
        return referenceRuns.get(evalCase.id)!;
      },
      readDiffOwlVersion: async () => "0.3.1",
      getBackendVersion: async () => null,
      writeResults,
      stdoutWrite: () => {},
      stderrWrite: (chunk) => {
        stderr.push(chunk);
      },
      createSpinner: noopSpinner,
    };

    const exitCode = await runEvalCommand(
      {
        corpus: corpusDir,
        trials: "3",
        compare: baselinePath,
        out: outDir,
      },
      deps,
    );

    expect(exitCode).toBe(0);
    expect(stderr.join("")).toContain("missing-validation");

    const failExitCode = await runEvalCommand(
      {
        corpus: corpusDir,
        trials: "3",
        compare: baselinePath,
        failOnRegression: true,
        out: outDir,
      },
      deps,
    );

    expect(failExitCode).toBe(1);
  });
});
