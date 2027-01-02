import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import chalk from "chalk";
import ora, { type Ora } from "ora";
import {
  loadConfigFromRoot,
  parseReviewContextDepth,
  ReviewConfidenceSchema,
  ReviewFocusListSchema,
} from "../config.js";
import {
  parseReviewBackend,
  reviewBackends,
  type ReviewBackend,
} from "../review/backend-selection.js";
import { parseReasoningVariant } from "../review/reasoning.js";
import type { EvalCase, EvalCorpus } from "./case-types.js";
import {
  normalizeCaseIds,
  parseEvalOutputFormat,
  parseEvalReportMode,
  parseEvalTrials,
  resolveEvalCorpusDir,
  resolveEvalOutDir,
  type EvalOutputFormat,
  type ParsedEvalCliOptions,
  type RawEvalCliOptions,
} from "./command-types.js";
import { loadEvalCorpus } from "./corpus.js";
import { parseEvalGateThresholds } from "./gates-types.js";
import { parseEvalJson } from "./json-types.js";
import { buildEvalManifestCaseHashes, readDiffOwlVersion } from "./manifest.js";
import {
  buildEvalReport,
  dualRunToBundles,
  writeEvalResults,
  type BuildEvalReportInput,
  type EvalCaseRunBundle,
} from "./report.js";
import {
  assertComparableReference,
  compareEvalResults,
  renderEvalComparisonSummary,
} from "./compare.js";
import { parseEvalResultsDocument } from "./report-types.js";
import { resolveEvalRunnerConfig, runEvalCase, runEvalCaseBoth } from "./runner.js";
import type { EvalRunnerOptions } from "./runner-types.js";

export type { ParsedEvalCliOptions } from "./command-types.js";

export interface EvalCommandSpinner {
  start(): void;
  update(text: string): void;
  succeed(text: string): void;
  fail(text: string): void;
}

export interface EvalCommandDependencies {
  cwd: () => string;
  now: () => Date;
  loadCorpus: typeof loadEvalCorpus;
  loadConfig: typeof loadConfigFromRoot;
  runCase: typeof runEvalCase;
  runCaseBoth: typeof runEvalCaseBoth;
  readDiffOwlVersion: typeof readDiffOwlVersion;
  getBackendVersion: (backend: ReviewBackend) => Promise<string | null>;
  writeResults: typeof writeEvalResults;
  stdoutWrite: (chunk: string) => void;
  stderrWrite: (chunk: string) => void;
  createSpinner: (text: string) => EvalCommandSpinner;
}

const defaultDependencies: EvalCommandDependencies = {
  cwd: () => process.cwd(),
  now: () => new Date(),
  loadCorpus: loadEvalCorpus,
  loadConfig: loadConfigFromRoot,
  runCase: runEvalCase,
  runCaseBoth: runEvalCaseBoth,
  readDiffOwlVersion,
  getBackendVersion: (backend) =>
    // The reviews are already finished, so a failed check must not discard them.
    reviewBackends[backend].version().catch((error: Error) => {
      console.error(
        chalk.yellow(
          `Could not check the ${reviewBackends[backend].name} version: ${error.message}`,
        ),
      );
      return null;
    }),
  writeResults: writeEvalResults,
  stdoutWrite: (chunk) => {
    process.stdout.write(chunk);
  },
  stderrWrite: (chunk) => {
    process.stderr.write(chunk);
  },
  createSpinner: (text) => wrapOraSpinner(ora(text).start()),
};

function wrapOraSpinner(spinner: Ora): EvalCommandSpinner {
  return {
    start: () => {
      spinner.start();
    },
    update: (text) => {
      spinner.text = text;
    },
    succeed: (text) => {
      spinner.succeed(text);
    },
    fail: (text) => {
      spinner.fail(text);
    },
  };
}

export function parseEvalCliOptions(cwd: string, raw: RawEvalCliOptions): ParsedEvalCliOptions {
  const options: ParsedEvalCliOptions = {
    corpusDir: resolveEvalCorpusDir(cwd, raw.corpus),
    caseIds: normalizeCaseIds(raw.case),
    trials: parseEvalTrials(raw.trials),
    mode: parseEvalReportMode(raw.mode),
    format: parseEvalOutputFormat(raw.format),
    failOnRegression: raw.failOnRegression === true,
  };

  // An empty value is a mistake to reject, not a request for the default.
  if (raw.backend !== undefined) {
    options.backend = parseReviewBackend(raw.backend);
  }
  if (raw.model) {
    options.model = raw.model;
  }
  if (raw.depth) {
    options.depth = parseReviewContextDepth(raw.depth);
  }
  if (raw.reasoning) {
    options.reasoning = parseReasoningVariant(raw.reasoning);
  }
  if (raw.minConfidence) {
    options.minConfidence = ReviewConfidenceSchema.parse(raw.minConfidence);
  }
  if (raw.focus && raw.focus.length > 0) {
    options.focus = ReviewFocusListSchema.parse(raw.focus);
  }
  if (raw.out) {
    options.out = raw.out;
  }
  if (raw.gate) {
    options.gatePath = raw.gate;
  }
  if (raw.compare) {
    options.comparePath = raw.compare;
  }

  return options;
}

export function selectEvalCases(corpus: EvalCorpus, caseIds: string[]): EvalCase[] {
  if (corpus.cases.length === 0) {
    throw new Error(`No eval cases found under ${corpus.dir}.`);
  }
  if (caseIds.length === 0) {
    return corpus.cases;
  }

  const byId = new Map(corpus.cases.map((entry) => [entry.id, entry]));
  const unknown = caseIds.filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    throw new Error(`Unknown eval case(s): ${unknown.join(", ")}`);
  }

  return caseIds.map((id) => byId.get(id)!);
}

export async function runEvalCommand(
  rawOptions: RawEvalCliOptions,
  dependencies: Partial<EvalCommandDependencies> = {},
): Promise<number> {
  const deps = { ...defaultDependencies, ...dependencies };
  const cwd = deps.cwd();

  let options: ParsedEvalCliOptions;
  try {
    options = parseEvalCliOptions(cwd, rawOptions);
  } catch (error) {
    failEval(deps, rawOptions.format === "json" ? "json" : "text", error);
    return 1;
  }

  const startedAt = deps.now();
  const timestamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const outDir = resolveEvalOutDir(cwd, options.out, timestamp);
  const spinner =
    options.format === "text" ? deps.createSpinner("Loading eval corpus...") : undefined;

  try {
    const corpus = await deps.loadCorpus(options.corpusDir);
    const cases = selectEvalCases(corpus, options.caseIds);
    const config = corpus.pinnedConfig ?? (await deps.loadConfig(cwd));
    const runnerOptions: EvalRunnerOptions = { trials: options.trials };
    if (options.backend) {
      runnerOptions.backend = options.backend;
    }
    if (options.model) {
      runnerOptions.model = options.model;
    }
    if (options.depth) {
      runnerOptions.depth = options.depth;
    }
    if (options.reasoning) {
      runnerOptions.reasoning = options.reasoning;
    }
    if (options.minConfidence) {
      runnerOptions.minConfidence = options.minConfidence;
    }
    if (options.focus) {
      runnerOptions.focus = options.focus;
    }

    // Reject an unusable backend, model, gate, or reference before any case spends a review.
    const { backend } = resolveEvalRunnerConfig(config, runnerOptions).executor.assignment
      .selection;

    const gateThresholds = options.gatePath
      ? await loadEvalGateThresholds(options.gatePath)
      : undefined;
    const reference = options.comparePath
      ? parseEvalResultsDocument(parseEvalJson(await readFile(options.comparePath, "utf8")))
      : undefined;
    if (reference) {
      assertComparableReference(reference, {
        corpus_version: corpus.version,
        cases: await buildEvalManifestCaseHashes(cases),
        mode: options.mode,
      });
    }

    const bundles = await runEvalCases(cases, options, runnerOptions, deps, spinner);
    const finishedAt = deps.now();
    const reportInput: BuildEvalReportInput = {
      corpus,
      config,
      options: runnerOptions,
      mode: options.mode,
      caseRuns: bundles,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      versions: {
        diffowlVersion: await deps.readDiffOwlVersion(cwd),
        nodeVersion: process.version,
        backendVersion: await deps.getBackendVersion(backend),
      },
      trials: options.trials,
    };
    if (gateThresholds) {
      reportInput.gateThresholds = gateThresholds;
    }
    const document = await buildEvalReport(reportInput);

    const gatePassed = document.gates?.passed ?? true;
    const comparison = reference ? compareEvalResults(reference, document) : undefined;

    let exitCode = gatePassed ? 0 : 1;
    if (comparison?.hasRegressions && options.failOnRegression) {
      exitCode = 1;
    }

    if (options.format === "json") {
      const payload = comparison ? { ...document, comparison } : document;
      deps.stdoutWrite(`${JSON.stringify(payload, null, 2)}\n`);
      return exitCode;
    }

    const paths = await deps.writeResults(outDir, document);
    if (comparison) {
      const comparisonSummary = renderEvalComparisonSummary(comparison);
      await writeFile(join(outDir, "eval-comparison.md"), comparisonSummary, "utf8");
    }
    spinner?.succeed(`Eval complete (${cases.length} case${cases.length === 1 ? "" : "s"})`);
    deps.stdoutWrite(`${chalk.dim("Metrics:")} ${paths.metricsPath}\n`);
    deps.stdoutWrite(`${chalk.dim("Full report:")} ${paths.jsonPath}\n`);
    deps.stdoutWrite(`${chalk.dim("Summary:")} ${paths.summaryPath}\n`);
    if (comparison) {
      deps.stdoutWrite(`${chalk.dim("Comparison:")} ${join(outDir, "eval-comparison.md")}\n`);
      if (comparison.hasRegressions) {
        deps.stdoutWrite(chalk.yellow("Regressions detected vs baseline\n"));
        for (const regression of comparison.regressions) {
          deps.stderrWrite(chalk.yellow(`  - ${regression}\n`));
        }
      } else {
        deps.stdoutWrite(chalk.green("No regressions vs baseline\n"));
      }
    }
    if (document.gates) {
      if (gatePassed) {
        deps.stdoutWrite(chalk.green("Gates passed\n"));
      } else {
        deps.stdoutWrite(chalk.red("Gates failed\n"));
        for (const failure of document.gates.failures) {
          deps.stdoutWrite(chalk.red(`  - ${failure}\n`));
        }
      }
    }
    return exitCode;
  } catch (error) {
    if (options.format === "text" && spinner) {
      spinner.fail(error instanceof Error ? error.message : String(error));
    } else {
      failEval(deps, options.format, error);
    }
    return 1;
  }
}

async function runEvalCases(
  cases: EvalCase[],
  options: ParsedEvalCliOptions,
  runnerOptions: EvalRunnerOptions,
  deps: EvalCommandDependencies,
  spinner: EvalCommandSpinner | undefined,
): Promise<EvalCaseRunBundle[]> {
  const bundles: EvalCaseRunBundle[] = [];

  for (let index = 0; index < cases.length; index++) {
    const evalCase = cases[index]!;
    spinner?.update(`Running ${evalCase.id} (${index + 1}/${cases.length})`);

    if (options.mode === "both") {
      const dual = await deps.runCaseBoth(evalCase, runnerOptions);
      bundles.push(dualRunToBundles(evalCase, dual));
      continue;
    }

    const run = await deps.runCase(evalCase, { ...runnerOptions, mode: options.mode });
    const bundle: EvalCaseRunBundle = { evalCase };
    if (options.mode === "diffowl") {
      bundle.diffowl = run;
    } else {
      bundle.baseline = run;
    }
    bundles.push(bundle);
  }

  return bundles;
}

async function loadEvalGateThresholds(gatePath: string) {
  const raw = parseEvalJson(await readFile(gatePath, "utf8"));
  return parseEvalGateThresholds(raw);
}

function failEval(deps: EvalCommandDependencies, format: EvalOutputFormat, cause: unknown): void {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (format === "json") {
    deps.stderrWrite(`${message}\n`);
    return;
  }
  deps.stderrWrite(chalk.red(message) + "\n");
}

export type { RawEvalCliOptions } from "./command-types.js";
