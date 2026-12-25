import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import type { DiffOwlConfig } from "../config.js";
import { loadEvalCorpus } from "./corpus.js";
import { parseEvalJson } from "./json-types.js";
import { parseEvalResultsDocument } from "./report-types.js";
import type { EvalCaseRunResult, EvalTrialResult } from "./runner-types.js";
import type { ReviewFinding } from "../review/types.js";
import { buildEvalReport, renderEvalSummary, writeEvalResults } from "./report.js";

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

const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } };

function makeTrial(
  caseId: string,
  findings: ReviewFinding[],
  trial = 0,
  overrides: Partial<EvalTrialResult> = {},
): EvalTrialResult {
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
    ...overrides,
  };
}

describe("buildEvalReport", () => {
  it("builds a schema v1 document from fixture runs", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    const bugCase = corpus.cases.find((entry) => entry.id === "missing-validation");
    const cleanCase = corpus.cases.find((entry) => entry.id === "harmless-trim");
    expect(bugCase).toBeDefined();
    expect(cleanCase).toBeDefined();

    const bugRun: EvalCaseRunResult = {
      caseId: bugCase!.id,
      mode: "diffowl",
      trials: [
        makeTrial(bugCase!.id, [makeFinding("src/user.ts", 4, "Empty id accepted")], 0, {
          durationMs: 1200,
        }),
        makeTrial(bugCase!.id, [], 1, { durationMs: 900 }),
      ],
    };
    const cleanRun: EvalCaseRunResult = {
      caseId: cleanCase!.id,
      mode: "diffowl",
      trials: [
        makeTrial(cleanCase!.id, [], 0, { durationMs: 800 }),
        makeTrial(cleanCase!.id, [makeFinding("src/util.ts", 1, "Nit")], 1, { durationMs: 700 }),
      ],
    };

    const document = await buildEvalReport({
      corpus,
      config: baseConfig,
      options: {},
      mode: "diffowl",
      trials: 2,
      startedAt: "2026-06-29T00:00:00.000Z",
      finishedAt: "2026-06-29T00:10:00.000Z",
      versions: {
        diffowlVersion: "0.3.1",
        nodeVersion: "v22.14.0",
        backendVersion: null,
      },
      caseRuns: [
        { evalCase: bugCase!, diffowl: bugRun },
        { evalCase: cleanCase!, diffowl: cleanRun },
      ],
      gateThresholds: { min_precision: 0.5 },
    });

    expect(document.schema_version).toBe(1);
    expect(document.manifest.corpus_version).toBe(corpus.version);
    expect(document.cases).toHaveLength(2);
    expect(document.aggregate.diffowl?.caseCount).toBe(2);
    expect(document.gates?.passed).toBe(true);
    expect(parseEvalResultsDocument(parseEvalJson(JSON.stringify(document))).schema_version).toBe(
      1,
    );
  });

  it("rejects malformed nested result metrics", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    const cleanCase = corpus.cases.find((entry) => entry.id === "harmless-trim");
    expect(cleanCase).toBeDefined();

    const run: EvalCaseRunResult = {
      caseId: cleanCase!.id,
      mode: "diffowl",
      trials: [makeTrial(cleanCase!.id, [])],
    };
    const document = await buildEvalReport({
      corpus,
      config: baseConfig,
      options: {},
      mode: "diffowl",
      trials: 1,
      startedAt: "2026-06-29T00:00:00.000Z",
      finishedAt: "2026-06-29T00:10:00.000Z",
      versions: { diffowlVersion: "0.3.1", nodeVersion: "v22.14.0", backendVersion: null },
      caseRuns: [{ evalCase: cleanCase!, diffowl: run }],
    });
    const raw = JSON.parse(JSON.stringify(document));
    raw.cases[0]!.diffowl!.metrics.precision = { mean: "bad", stddev: 0, values: [1] };

    expect(() => parseEvalResultsDocument(parseEvalJson(JSON.stringify(raw)))).toThrow();
  });

  it("writes eval-results.json, eval-metrics.json, and eval-summary.md", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    const evalCase = corpus.cases.find((entry) => entry.id === "harmless-trim");
    expect(evalCase).toBeDefined();

    const run: EvalCaseRunResult = {
      caseId: evalCase!.id,
      mode: "diffowl",
      trials: [makeTrial(evalCase!.id, [], 0, { usage: { cost: 2, tokens } })],
    };

    const document = await buildEvalReport({
      corpus,
      config: baseConfig,
      options: {},
      mode: "diffowl",
      trials: 1,
      startedAt: "2026-06-29T00:00:00.000Z",
      finishedAt: "2026-06-29T00:01:00.000Z",
      versions: {
        diffowlVersion: "0.3.1",
        nodeVersion: "v22.14.0",
        backendVersion: null,
      },
      caseRuns: [{ evalCase: evalCase!, diffowl: run }],
    });

    const outDir = await mkdtemp(join(tmpdir(), "diffowl-eval-report-"));
    const paths = await writeEvalResults(outDir, document);
    const json = await readFile(paths.jsonPath, "utf8");
    const metrics = await readFile(paths.metricsPath, "utf8");
    const summary = await readFile(paths.summaryPath, "utf8");

    expect(paths.jsonPath).toContain("eval-results.json");
    expect(paths.metricsPath).toContain("eval-metrics.json");
    expect(paths.summaryPath).toContain("eval-summary.md");
    expect(JSON.parse(json).schema_version).toBe(1);
    expect(JSON.parse(metrics).cases[0].diffowl.run).toBeUndefined();
    expect(JSON.parse(metrics).cases[0].diffowl.metrics.caseId).toBe("harmless-trim");
    expect(summary).toContain("# DiffOwl Eval Summary");
    expect(summary).toContain("## At a Glance");
    expect(summary).toContain("| Usage mean cost | 2.000 | n/a | n/a |");
    expect(summary).toContain("harmless-trim");
  });

  it.each([
    { baselineCost: 1, costs: [0, 1, -1] },
    { baselineCost: null, costs: [null, null, null] },
  ])(
    "renders paired means with a baseline cost of $baselineCost",
    async ({ baselineCost, costs }) => {
      const corpus = await loadEvalCorpus(corpusDir);
      const bug = corpus.cases.find((entry) => entry.id === "missing-validation")!;
      const clean = corpus.cases.find((entry) => entry.id === "harmless-trim")!;
      const run = (
        caseId: string,
        mode: EvalCaseRunResult["mode"],
        durationMs: number,
        cost: number | null,
      ): EvalCaseRunResult => ({
        caseId,
        mode,
        trials: [
          makeTrial(caseId, [], 0, {
            mode,
            durationMs,
            usage: { cost, tokens },
          }),
        ],
      });
      const document = await buildEvalReport({
        corpus,
        config: baseConfig,
        options: {},
        mode: "both",
        trials: 1,
        startedAt: "2026-06-29T00:00:00.000Z",
        finishedAt: "2026-06-29T00:01:00.000Z",
        versions: { diffowlVersion: "0.3.1", nodeVersion: "v22.14.0", backendVersion: null },
        caseRuns: [
          {
            evalCase: bug,
            diffowl: run(bug.id, "diffowl", 100, 0),
            baseline: run(bug.id, "baseline", 200, baselineCost),
          },
          {
            evalCase: clean,
            diffowl: run(clean.id, "diffowl", 900, 8),
            baseline: run(clean.id, "baseline", 400, null),
          },
        ],
      });

      const summary = renderEvalSummary(document);
      const metric = (label: string) =>
        summary
          .split("\n")
          .find((line) => line.includes(label))
          ?.split("|")
          .slice(2, 5)
          .map((cell) => (cell.trim() === "n/a" ? null : Number.parseFloat(cell)));
      // The raw report includes unpaired observations. Only comparable cases go into the table.
      expect(document.aggregate.diffowl?.usage.meanCost).toBe(4);
      expect(document.aggregate.diffowl?.latencyMs.p50).toBe(100);
      expect(metric("Usage mean cost")).toEqual(costs);
      expect(metric("Latency p50 (ms)")).toEqual([500, 300, 200]);
    },
  );

  it("compares the modes only on cases that both completed", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    const bug = corpus.cases.find((entry) => entry.id === "missing-validation")!;
    const clean = corpus.cases.find((entry) => entry.id === "harmless-trim")!;
    const run = (
      caseId: string,
      mode: EvalCaseRunResult["mode"],
      error?: string,
    ): EvalCaseRunResult => ({
      caseId,
      mode,
      trials: [{ ...makeTrial(caseId, [], 0, { mode }), ...(error ? { error } : null) }],
    });
    const document = await buildEvalReport({
      corpus,
      config: baseConfig,
      options: {},
      mode: "both",
      trials: 1,
      startedAt: "2026-06-29T00:00:00.000Z",
      finishedAt: "2026-06-29T00:01:00.000Z",
      versions: { diffowlVersion: "0.3.1", nodeVersion: "v22.14.0", backendVersion: null },
      caseRuns: [
        // Only DiffOwl completed this case, and it missed the finding.
        {
          evalCase: bug,
          diffowl: run(bug.id, "diffowl"),
          baseline: run(bug.id, "baseline", "timed out"),
        },
        {
          evalCase: clean,
          diffowl: run(clean.id, "diffowl"),
          baseline: run(clean.id, "baseline"),
        },
      ],
    });

    expect(document.aggregate.diffowl?.recall?.mean).toBe(0.5);
    expect(renderEvalSummary(document)).toContain("| Recall | 1.000 | 1.000 | 0.000 |");
  });

  it("includes identity score in JSON when case tags declare an identity kind", async () => {
    const corpus = await loadEvalCorpus(corpusDir);
    const evalCase = corpus.cases.find((entry) => entry.id === "harmless-trim");
    expect(evalCase).toBeDefined();

    const identityEvalCase = {
      ...evalCase!,
      tags: [...evalCase!.tags, "identity:recognize-same"],
      steps: [
        {
          patchPath: evalCase!.steps[0]!.patchPath,
          expected: [
            {
              file: "src/util.ts",
              line: 1,
              line_tolerance: 2,
              min_severity: "warning" as const,
              must_detect: true,
            },
          ],
        },
        {
          patchPath: evalCase!.steps[0]!.patchPath,
          expected: [
            {
              file: "src/util.ts",
              line: 1,
              line_tolerance: 2,
              min_severity: "warning" as const,
              must_detect: true,
            },
          ],
        },
      ],
    };

    const run: EvalCaseRunResult = {
      caseId: identityEvalCase.id,
      mode: "diffowl",
      trials: [
        makeTrial(identityEvalCase.id, [makeFinding("src/util.ts", 1, "Matched")], 0, {
          identitySteps: [
            {
              step: 0,
              fingerprints: ["fp-a"],
              durableIds: ["fnd_1"],
              classifications: ["new"],
              findings: [makeFinding("src/util.ts", 1, "Matched")],
            },
            {
              step: 1,
              fingerprints: ["fp-a"],
              durableIds: ["fnd_1"],
              classifications: ["existing"],
              findings: [makeFinding("src/util.ts", 1, "Matched")],
            },
          ],
        }),
      ],
    };

    const document = await buildEvalReport({
      corpus,
      config: baseConfig,
      options: {},
      mode: "diffowl",
      trials: 1,
      startedAt: "2026-06-29T00:00:00.000Z",
      finishedAt: "2026-06-29T00:01:00.000Z",
      versions: {
        diffowlVersion: "0.3.1",
        nodeVersion: "v22.14.0",
        backendVersion: null,
      },
      caseRuns: [{ evalCase: identityEvalCase, diffowl: run }],
    });

    const parsed = parseEvalResultsDocument(parseEvalJson(JSON.stringify(document)));
    expect(parsed.cases[0]?.diffowl?.identity?.kind).toBe("recognize-same");
    expect(parsed.cases[0]?.diffowl?.identity?.passed).toBe(true);
  });
});
