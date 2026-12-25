import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { DiffOwlConfig } from "../config.js";
import { hashCase } from "./corpus.js";
import type { EvalCase, EvalCorpus } from "./case-types.js";
import type { EvalRunnerOptions } from "./runner-types.js";
import { resolveEvalRunnerConfig } from "./runner.js";
import { reasoningVariant } from "../review/reasoning.js";
import type {
  EvalManifestCase,
  EvalManifestVersions,
  EvalReportMode,
  EvalRunManifest,
} from "./manifest-types.js";
import { parseEvalJson } from "./json-types.js";

const DiffOwlPackageJsonSchema = z.object({ version: z.string().optional() });

export interface BuildEvalManifestInput {
  corpus: EvalCorpus;
  cases: EvalCase[];
  config: DiffOwlConfig;
  options: EvalRunnerOptions;
  mode: EvalReportMode;
  trials: number;
  startedAt: string;
  finishedAt: string;
  versions: EvalManifestVersions;
}

export async function buildEvalManifestCaseHashes(cases: EvalCase[]): Promise<EvalManifestCase[]> {
  const hashes: EvalManifestCase[] = [];

  for (const evalCase of cases) {
    const caseHashes = await hashCase(evalCase);
    hashes.push({
      id: evalCase.id,
      ...(evalCase.source.kind === "history" && {
        source: { kind: "history", commit: evalCase.source.commit },
      }),
      case_json_hash: caseHashes.caseJsonHash,
      patch_hash: caseHashes.patchHash,
    });
  }

  return hashes.sort((left, right) => left.id.localeCompare(right.id));
}

export async function buildEvalManifest(input: BuildEvalManifestInput): Promise<EvalRunManifest> {
  const {
    config: effectiveConfig,
    executor: { assignment },
  } = resolveEvalRunnerConfig(input.config, input.options);

  return {
    corpus_version: input.corpus.version,
    cases: await buildEvalManifestCaseHashes(input.cases),
    backend: assignment.selection.backend,
    model: assignment.selection.requestedModel,
    reasoning: reasoningVariant(assignment.reasoning) ?? null,
    depth: effectiveConfig.context.depth,
    min_confidence: effectiveConfig.min_confidence,
    focus: effectiveConfig.focus,
    trials: input.trials,
    mode: input.mode,
    diffowl_version: input.versions.diffowlVersion,
    node_version: input.versions.nodeVersion,
    backend_version: input.versions.backendVersion,
    opencode_version:
      assignment.selection.backend === "opencode" ? input.versions.backendVersion : null,
    started_at: input.startedAt,
    finished_at: input.finishedAt,
  };
}

export async function readDiffOwlVersion(rootDir = process.cwd()): Promise<string> {
  const packageJson = DiffOwlPackageJsonSchema.safeParse(
    parseEvalJson(await readFile(join(rootDir, "package.json"), "utf8")),
  );
  if (!packageJson.success || !packageJson.data.version) {
    throw new Error("package.json is missing a version field.");
  }
  return packageJson.data.version;
}
