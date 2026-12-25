import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ReviewResult } from "../review/types.js";
import type { ReviewFinding } from "../review/types.js";
import type { EvalCase } from "./case-types.js";
import { loadEvalCase } from "./corpus.js";
import type { EvalIdentityStepContext } from "./identity-runner.js";
import { runEvalIdentityTrial } from "./identity-runner.js";
import type { EvalIdentityStepResult, EvalTrialResult } from "./runner-types.js";
import { buildDiffowlGetFindingsForStep } from "./runner.js";

let tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs = [];
});

const repeatedFinding: ReviewFinding = {
  severity: "warning",
  file: "src/repeated.ts",
  line: 4,
  confidence: "high",
  title: "Missing null check on user id",
  body: "The handler accepts an empty id without validation.",
  evidence: "if (!id) return null;",
};

// Same changed file as the fixture patches — findings outside the diff are
// dropped by the pipeline's changed-file filter before they reach identity.
const otherFinding: ReviewFinding = {
  severity: "error",
  file: "src/repeated.ts",
  line: 6,
  confidence: "high",
  title: "Unhandled promise rejection",
  body: "The async call is not awaited or caught.",
  evidence: "void fetchData();",
};

/**
 * Drives the production step adapter with a stubbed model, so these tests
 * exercise the real persist and durable-identity path rather than a parallel one.
 */
function pipelineStep(
  findingsByStep: ReviewFinding[][],
  beforeStep?: (ctx: EvalIdentityStepContext) => Promise<void>,
): (ctx: EvalIdentityStepContext) => Promise<{ findings: ReviewFinding[] }> {
  let call = 0;
  const getFindingsForStep = buildDiffowlGetFindingsForStep(
    {},
    {
      executor: {
        execute: async (): Promise<{ review: ReviewResult; timings: [] }> => ({
          review: {
            sessionId: `session-step-${call}`,
            report: { summary: "Step review.", findings: findingsByStep[call++] ?? [] },
          },
          timings: [],
        }),
      },
    },
  );

  return async (ctx) => {
    await beforeStep?.(ctx);
    return getFindingsForStep(ctx);
  };
}

describe("runEvalIdentityTrial", () => {
  describe("across two steps", () => {
    let trial: EvalTrialResult;
    let first: EvalIdentityStepResult;
    let second: EvalIdentityStepResult;
    const changedByStep: string[] = [];
    let stateDbSeen = false;

    // Each trial creates a repository and runs two reviews, so these tests share one.
    beforeAll(async () => {
      trial = await runEvalIdentityTrial(
        await createTwoStepCase(),
        {},
        {
          getFindingsForStep: pipelineStep(
            [
              [repeatedFinding, { ...repeatedFinding, line: 5 }],
              // The repeated finding moves, so an ID reused by position would be wrong.
              [otherFinding, { ...repeatedFinding, line: 18 }],
            ],
            async (ctx) => {
              const { stdout } = await execa("git", ["diff", "--name-only", "HEAD~1", "HEAD"], {
                cwd: ctx.workDir,
              });
              changedByStep.push(stdout);
              if (ctx.stepIndex === 1) {
                await access(join(ctx.diffOwlDir, "state.db"));
                stateDbSeen = true;
              }
            },
          ),
        },
      );
      expect(trial.error).toBeUndefined();
      expect(trial.identitySteps).toHaveLength(2);
      first = trial.identitySteps![0]!;
      second = trial.identitySteps![1]!;
    }, 30_000);

    it("persists the same fingerprint across steps as existing with a stable durable id", () => {
      expect(first.classifications).toEqual(["new"]);
      expect(second.classifications[1]).toBe("existing");
      expect(first.durableIds[0]).toBeTruthy();
      expect(second.durableIds[1]).toBe(first.durableIds[0]);
      expect(second.fingerprints[1]).toBe(first.fingerprints[0]);
      expect(trial.findings[1]?.durable?.classification).toBe("existing");
      expect(stateDbSeen).toBe(true);
    });

    it("reviews only fixture changes in every step", () => {
      expect(changedByStep).toEqual(["src/repeated.ts", "src/repeated.ts"]);
    });

    it("assigns distinct durable ids for different findings across steps", () => {
      expect(second.classifications[0]).toBe("new");
      expect(second.durableIds[0]).toBeTruthy();
      expect(second.durableIds[0]).not.toBe(first.durableIds[0]);
    });

    it("collapses colliding fingerprints the way a real review does", () => {
      // The persist path deduplicates by fingerprint, so the graded step sees one
      // finding — the same count a user would see in the report.
      expect(first.findings).toHaveLength(1);
      expect(first.fingerprints).toHaveLength(1);
      expect(first.durableIds).toHaveLength(1);
      expect(first.classifications).toHaveLength(1);
      expect(first.findings[0]?.durable?.id).toBe(first.durableIds[0]);

      // The pre-dedup snapshot keeps both reported findings even though persistence
      // merged them, so the scorer can tell "merged by persistence" apart from "the
      // model never reported it".
      expect(first.preDedupFindings?.map(({ line }) => line)).toEqual([4, 5]);
    });

    it("carries the pre-dedup snapshot when reported findings have distinct fingerprints", () => {
      // Nothing merged: the snapshot and the surviving findings are the same size.
      expect(second.findings).toHaveLength(2);
      expect(second.preDedupFindings?.map(({ line }) => line)).toEqual([6, 18]);
    });
  });

  it("rejects multi-step cases with staged target", async () => {
    const evalCase = await createTwoStepCase({ target: "staged" });
    const result = await runEvalIdentityTrial(
      evalCase,
      {},
      {
        getFindingsForStep: pipelineStep([[repeatedFinding]]),
      },
    );

    expect(result.error).toMatch(/target "commit"/);
    expect(result.identitySteps).toBeUndefined();
  });
});

async function createTwoStepCase(overrides?: { target?: "staged" | "commit" }): Promise<EvalCase> {
  const root = await mkdtemp(join(tmpdir(), "eval-identity-fixture-"));
  tempDirs.push(root);
  const caseDir = join(root, "identity-two-step");
  const baseDir = join(caseDir, "base", "src");
  await mkdir(baseDir, { recursive: true });
  await writeFile(join(baseDir, "repeated.ts"), "export const x = 1;\n", "utf8");
  await writeFile(join(baseDir, "other.ts"), "export const y = 2;\n", "utf8");
  await writeFile(join(caseDir, "base", ".diffowl.yml"), "model: provider/model\n", "utf8");

  const step0Patch = [
    "diff --git a/src/repeated.ts b/src/repeated.ts",
    "index 1111111..2222222 100644",
    "--- a/src/repeated.ts",
    "+++ b/src/repeated.ts",
    "@@ -1 +1,2 @@",
    " export const x = 1;",
    "+export const step0 = true;",
    "",
  ].join("\n");
  const step1Patch = [
    "diff --git a/src/repeated.ts b/src/repeated.ts",
    "index 2222222..3333333 100644",
    "--- a/src/repeated.ts",
    "+++ b/src/repeated.ts",
    "@@ -1,2 +1,3 @@",
    " export const x = 1;",
    " export const step0 = true;",
    "+export const step1 = true;",
    "",
  ].join("\n");

  await writeFile(join(caseDir, "step-0.patch"), step0Patch, "utf8");
  await writeFile(join(caseDir, "step-1.patch"), step1Patch, "utf8");
  await writeFile(
    join(caseDir, "case.json"),
    `${JSON.stringify({
      id: "identity-two-step",
      category: "bug",
      language: "typescript",
      description: "Two-step identity eval fixture.",
      target: overrides?.target ?? "commit",
      expected: [],
      steps: [
        {
          patchPath: "step-0.patch",
          expected: [{ file: "src/repeated.ts", line: 2, min_severity: "warning" }],
        },
        {
          patchPath: "step-1.patch",
          expected: [{ file: "src/repeated.ts", line: 3, min_severity: "warning" }],
        },
      ],
      tags: ["identity"],
    })}\n`,
    "utf8",
  );

  return loadEvalCase(caseDir);
}
