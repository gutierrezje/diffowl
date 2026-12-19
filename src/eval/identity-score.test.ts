import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewFinding, ReviewOptions, ReviewResult } from "../review/types.js";
import { dismissFindingByLocator, withFindingDatabase } from "../state/findings-query.js";
import type { EvalCase, EvalExpectedFinding } from "./case-types.js";
import { loadEvalCase } from "./corpus.js";
import { runEvalIdentityTrial } from "./identity-runner.js";
import { buildDiffowlGetFindingsForStep } from "./runner.js";
import {
  resolveEvalIdentityKind,
  scoreEvalIdentity,
  tryScoreEvalIdentity,
} from "./identity-score.js";
import type { EvalIdentityStepResult } from "./runner-types.js";

let tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs = [];
});

function withExecutor(runReview: (options: ReviewOptions) => Promise<ReviewResult>) {
  return {
    executor: {
      execute: async ({ review }: { review: ReviewOptions }) => ({
        review: await runReview(review),
        timings: [],
      }),
    },
  };
}

const baseFinding: ReviewFinding = {
  severity: "warning",
  file: "src/a.ts",
  line: 4,
  confidence: "high",
  title: "Missing validation",
  body: "Input is not validated.",
  evidence: "validate(input);",
};

const otherFinding: ReviewFinding = {
  severity: "warning",
  file: "src/b.ts",
  line: 6,
  confidence: "high",
  title: "Unhandled edge case",
  body: "Branch is unreachable.",
  evidence: "handleEdge();",
};

// Matches neither keep-distinct anchor (src/a.ts, src/b.ts).
const unrelatedFinding: ReviewFinding = {
  severity: "warning",
  file: "src/c.ts",
  line: 9,
  confidence: "high",
  title: "Noisy log line",
  body: "Debug logging left in place.",
  evidence: "console.log(debug);",
};

type IdentityScoreCase = Pick<EvalCase, "id" | "expected" | "steps" | "tags" | "identity">;

const twoStepExpected: EvalExpectedFinding[] = [
  {
    file: "src/a.ts",
    line: 4,
    line_tolerance: 2,
    min_severity: "warning" as const,
    must_detect: true,
  },
  {
    file: "src/a.ts",
    line: 18,
    line_tolerance: 2,
    min_severity: "warning" as const,
    must_detect: true,
  },
];

const twoStepEvalCase: IdentityScoreCase = {
  id: "synthetic-recognize",
  expected: [],
  steps: [
    { patchPath: "a.patch", expected: [twoStepExpected[0]!] },
    { patchPath: "b.patch", expected: [twoStepExpected[1]!] },
  ],
  tags: [],
};

const corpusDir = join(import.meta.dirname, "../../eval/corpus");

describe("resolveEvalIdentityKind", () => {
  it("reads prefixed and bare identity tags", () => {
    expect(resolveEvalIdentityKind({ id: "x", tags: ["identity:recognize-same"] })).toBe(
      "recognize-same",
    );
    expect(resolveEvalIdentityKind({ id: "x", tags: ["keep-distinct"] })).toBe("keep-distinct");
    expect(resolveEvalIdentityKind({ id: "x", tags: ["bug"] })).toBeUndefined();
  });

  it("prefers identity object over tags", () => {
    expect(
      resolveEvalIdentityKind({
        id: "x",
        tags: ["identity:keep-distinct"],
        identity: { kind: "recognize-same" },
      }),
    ).toBe("recognize-same");
  });

  it("resolves normalized alias from identity object", () => {
    expect(
      resolveEvalIdentityKind({
        id: "x",
        tags: [],
        identity: { kind: "recognize-same" },
      }),
    ).toBe("recognize-same");
  });
});

describe("scoreEvalIdentity recognize-same", () => {
  const cases = [
    {
      name: "same fingerprint and existing classification",
      trial: {
        identitySteps: [
          step(0, ["fp-same"], ["fnd_1"], ["new"], [baseFinding]),
          step(1, ["fp-same"], ["fnd_1"], ["existing"], [{ ...baseFinding, line: 18 }]),
        ],
      },
      want: { passed: true, naReason: undefined, anchorStatus: "pass" as const },
    },
    {
      name: "later new with different durable id",
      trial: {
        identitySteps: [
          step(0, ["fp-same"], ["fnd_1"], ["new"], [baseFinding]),
          step(1, ["fp-other"], ["fnd_2"], ["new"], [{ ...baseFinding, line: 18 }]),
        ],
      },
      want: { passed: false, naReason: undefined, anchorStatus: "fail" as const },
    },
    {
      name: "later existing with different durable id",
      trial: {
        identitySteps: [
          step(0, ["fp-a"], ["fnd_1"], ["new"], [baseFinding]),
          step(1, ["fp-b"], ["fnd_2"], ["existing"], [{ ...baseFinding, line: 18 }]),
        ],
      },
      want: { passed: false, naReason: undefined, anchorStatus: "fail" as const },
    },
    {
      name: "detection miss on later step",
      trial: {
        identitySteps: [
          step(0, ["fp-same"], ["fnd_1"], ["new"], [baseFinding]),
          step(1, [], [], [], []),
        ],
      },
      want: { passed: true, naReason: "detection miss", anchorStatus: "na" as const },
    },
  ] as const;

  it.each(cases)("$name", ({ trial, want }) => {
    const score = scoreEvalIdentity({
      kind: "recognize-same",
      evalCase: twoStepEvalCase,
      trial: { identitySteps: [...trial.identitySteps] },
    });

    expect(score.kind).toBe("recognize-same");
    expect(score.passed).toBe(want.passed);
    expect(score.naReason).toBe(want.naReason);
    expect(score.detail.anchors[0]?.status).toBe(want.anchorStatus);
  });

  it("falls back to top-level expected when step expected is empty", () => {
    const score = scoreEvalIdentity({
      kind: "recognize-same",
      evalCase: {
        id: "top-level-expected",
        expected: [
          {
            file: "src/a.ts",
            line: 4,
            line_tolerance: 2,
            min_severity: "warning",
            must_detect: true,
          },
        ],
        steps: [
          { patchPath: "a.patch", expected: [] },
          { patchPath: "b.patch", expected: [] },
        ],
        tags: [],
      },
      trial: {
        identitySteps: [
          step(0, ["fp-same"], ["fnd_1"], ["new"], [baseFinding]),
          step(1, ["fp-same"], ["fnd_1"], ["existing"], [baseFinding]),
        ],
      },
    });

    expect(score.passed).toBe(true);
    expect(score.naReason).toBeUndefined();
    expect(score.detail.anchors[0]?.status).toBe("pass");
  });

  it("falls back to seed expected when later step has no expected of its own", () => {
    const score = scoreEvalIdentity({
      kind: "recognize-same",
      evalCase: {
        id: "later-empty-expected",
        expected: [
          {
            file: "src/other.ts",
            line: 99,
            line_tolerance: 0,
            min_severity: "warning",
            must_detect: true,
          },
        ],
        steps: [
          {
            patchPath: "a.patch",
            expected: [
              {
                file: "src/a.ts",
                line: 4,
                line_tolerance: 2,
                min_severity: "warning",
                must_detect: true,
              },
            ],
          },
          { patchPath: "b.patch", expected: [] },
        ],
        tags: [],
      },
      trial: {
        identitySteps: [
          step(0, ["fp-same"], ["fnd_1"], ["new"], [baseFinding]),
          step(1, ["fp-same"], ["fnd_1"], ["existing"], [baseFinding]),
        ],
      },
    });

    expect(score.passed).toBe(true);
    expect(score.naReason).toBeUndefined();
    expect(score.detail.anchors[0]?.status).toBe("pass");
  });

  it("does not reuse one seed finding across overlapping recognize-same anchors", () => {
    const score = scoreEvalIdentity({
      kind: "recognize-same",
      evalCase: {
        id: "overlapping-recognize",
        expected: [],
        steps: [
          {
            patchPath: "a.patch",
            expected: [
              {
                file: "src/a.ts",
                line: 4,
                line_tolerance: 5,
                min_severity: "warning",
                must_detect: true,
              },
              {
                file: "src/a.ts",
                line: 5,
                line_tolerance: 5,
                min_severity: "warning",
                must_detect: true,
              },
            ],
          },
          {
            patchPath: "b.patch",
            expected: [
              {
                file: "src/a.ts",
                line: 4,
                line_tolerance: 5,
                min_severity: "warning",
                must_detect: true,
              },
              {
                file: "src/a.ts",
                line: 5,
                line_tolerance: 5,
                min_severity: "warning",
                must_detect: true,
              },
            ],
          },
        ],
        tags: [],
      },
      trial: {
        identitySteps: [
          step(0, ["fp-a"], ["fnd_1"], ["new"], [baseFinding]),
          step(1, ["fp-a"], ["fnd_1"], ["existing"], [baseFinding]),
        ],
      },
    });

    expect(score.detail.anchors.map((anchor) => anchor.status)).toEqual(["pass", "na"]);
    expect(score.passed).toBe(true);
  });
});

describe("scoreEvalIdentity keep-distinct", () => {
  const keepDistinctCase: IdentityScoreCase = {
    id: "synthetic-keep-distinct",
    expected: [
      {
        file: "src/a.ts",
        line: 4,
        line_tolerance: 2,
        min_severity: "warning" as const,
        must_detect: true,
      },
      {
        file: "src/b.ts",
        line: 6,
        line_tolerance: 2,
        min_severity: "warning" as const,
        must_detect: true,
      },
    ],
    steps: [{ patchPath: "a.patch", expected: [] }],
    tags: [],
  };

  it.each([
    { name: "distinct identities", fingerprints: ["a", "b"], ids: ["1", "2"], passed: true },
    { name: "shared fingerprint", fingerprints: ["a", "a"], ids: ["1", "2"], passed: false },
    { name: "shared durable id", fingerprints: ["a", "b"], ids: ["1", "1"], passed: false },
    { name: "both shared", fingerprints: ["a", "a"], ids: ["1", "1"], passed: false },
  ])("checks $name regardless of finding order", ({ fingerprints, ids, passed }) => {
    for (const findings of [
      [baseFinding, otherFinding],
      [otherFinding, baseFinding],
    ]) {
      const score = scoreEvalIdentity({
        kind: "keep-distinct",
        evalCase: keepDistinctCase,
        trial: { identitySteps: [step(0, fingerprints, ids, ["new", "new"], findings)] },
      });
      expect(score.kind).toBe("keep-distinct");
      expect(score.passed).toBe(passed);
      expect(score.naReason).toBeUndefined();
    }
  });

  it.each([
    { findings: [baseFinding], statuses: ["pass", "na"] },
    { findings: [otherFinding], statuses: ["na", "pass"] },
    { findings: [], statuses: ["na", "na"] },
  ])(
    "keeps missing detections separate from identity failures ($statuses)",
    ({ findings, statuses }) => {
      const score = scoreEvalIdentity({
        kind: "keep-distinct",
        evalCase: keepDistinctCase,
        trial: {
          identitySteps: [
            step(
              0,
              findings.map(() => "a"),
              findings.map(() => "1"),
              findings.map(() => "new"),
              findings,
            ),
          ],
        },
      });
      expect(score.passed).toBe(true);
      expect(score.naReason).toBeTruthy();
      expect(score.detail.anchors.map((anchor) => anchor.status)).toEqual(statuses);
    },
  );

  it("fails when dedup collapsed a reported anchor into the surviving finding", () => {
    const sameFileCase = {
      ...keepDistinctCase,
      expected: [
        keepDistinctCase.expected[0]!,
        { ...keepDistinctCase.expected[1]!, file: "src/a.ts", line: 14 },
      ],
    };
    const collidingOtherAnchor = { ...baseFinding, line: 14 };
    const score = scoreEvalIdentity({
      kind: "keep-distinct",
      evalCase: sameFileCase,
      trial: {
        identitySteps: [
          // Both distinct anchors were reported pre-dedup; only one survived.
          step(
            0,
            ["fp-same"],
            ["fnd_1"],
            ["new"],
            [baseFinding],
            [baseFinding, collidingOtherAnchor],
          ),
        ],
      },
    });

    // Both anchors were reported; persistence merged them. That is an identity
    // failure, not the detection miss the anchor count alone would suggest.
    expect(score.passed).toBe(false);
    expect(score.naReason).toBeUndefined();
    expect(score.detail.anchors.some((anchor) => anchor.status === "fail")).toBe(true);
    expect(score.detail.summary).toContain("failed identity check");
  });

  it("fails only collapsed anchors when another anchor was never detected", () => {
    const threeAnchorCase = {
      ...keepDistinctCase,
      expected: [
        keepDistinctCase.expected[0]!,
        { ...keepDistinctCase.expected[1]!, file: "src/a.ts", line: 14 },
        { ...keepDistinctCase.expected[1]!, file: "src/a.ts", line: 24 },
      ],
    };
    const collidingOtherAnchor = { ...baseFinding, line: 14 };
    const score = scoreEvalIdentity({
      kind: "keep-distinct",
      evalCase: threeAnchorCase,
      trial: {
        identitySteps: [
          step(
            0,
            ["fp-same"],
            ["fnd_1"],
            ["new"],
            [baseFinding],
            [baseFinding, collidingOtherAnchor],
          ),
        ],
      },
      minDistinct: 2,
    });

    expect(score.passed).toBe(false);
    expect(score.detail.anchors.map((anchor) => anchor.status)).toEqual(["pass", "fail", "na"]);
    expect(score.detail.summary).toBe("1 anchor(s) failed identity check");
  });

  it("does not misclassify lifecycle suppression as a dedup collapse", () => {
    const score = scoreEvalIdentity({
      kind: "keep-distinct",
      evalCase: keepDistinctCase,
      trial: {
        identitySteps: [
          // Both distinct anchors survived fingerprint deduplication, but only
          // the actionable one remains in the report after lifecycle suppression.
          step(0, ["fp-a"], ["fnd_1"], ["new"], [baseFinding], [baseFinding, otherFinding]),
        ],
      },
    });

    expect(score.passed).toBe(true);
    expect(score.naReason).toBe("lifecycle-suppressed anchors");
    expect(score.detail.anchors.some((anchor) => anchor.status === "fail")).toBe(false);
  });

  it("does not treat unquoted findings as a keep-distinct collapse", () => {
    const unquotedA: ReviewFinding = {
      severity: "warning",
      file: "src/a.ts",
      line: 4,
      confidence: "high",
      title: "Missing validation",
      body: "Input is not validated.",
    };
    const unquotedB: ReviewFinding = {
      severity: "warning",
      file: "src/b.ts",
      line: 6,
      confidence: "high",
      title: "Unhandled edge case",
      body: "Branch is unreachable.",
    };
    const score = scoreEvalIdentity({
      kind: "keep-distinct",
      evalCase: keepDistinctCase,
      trial: {
        identitySteps: [
          step(
            0,
            ["", ""],
            ["", ""],
            ["new", "new"],
            [unquotedA, unquotedB],
            [unquotedA, unquotedB],
          ),
        ],
      },
    });

    expect(score.passed).toBe(true);
    expect(score.naReason).toBe("untracked anchors");
    expect(score.detail.anchors.some((anchor) => anchor.status === "fail")).toBe(false);
  });

  it("still reports a genuine detection miss as n/a when nothing collapsed", () => {
    const score = scoreEvalIdentity({
      kind: "keep-distinct",
      evalCase: keepDistinctCase,
      trial: {
        // Only one anchor ever reported: pre-dedup and post-dedup agree at one.
        identitySteps: [step(0, ["fp-a"], ["fnd_1"], ["new"], [baseFinding], [baseFinding])],
      },
    });

    expect(score.passed).toBe(true);
    expect(score.naReason).toBe("insufficient detected anchors");
  });

  it("reports duplicate reporting of one anchor plus a miss as n/a, not a collapse", () => {
    const score = scoreEvalIdentity({
      kind: "keep-distinct",
      evalCase: keepDistinctCase,
      trial: {
        identitySteps: [
          // The model reported anchor A twice and never reported anchor B. Dedup
          // merges the two A copies, so the anchor count still falls short — but
          // this is a detection miss on B, not two distinct anchors collapsing.
          step(
            0,
            ["fp-a"],
            ["fnd_1"],
            ["new"],
            [baseFinding],
            [baseFinding, { ...baseFinding, line: 5 }],
          ),
        ],
      },
    });

    expect(score.passed).toBe(true);
    expect(score.naReason).toBe("insufficient detected anchors");
  });

  it("ignores a collapse unrelated to the matched anchors", () => {
    const score = scoreEvalIdentity({
      kind: "keep-distinct",
      evalCase: keepDistinctCase,
      trial: {
        identitySteps: [
          // A second finding was reported and collapsed, but it matches no
          // expected anchor, so it cannot account for the shortfall.
          step(0, ["fp-a"], ["fnd_1"], ["new"], [baseFinding], [baseFinding, unrelatedFinding]),
        ],
      },
    });

    expect(score.passed).toBe(true);
    expect(score.naReason).toBe("insufficient detected anchors");
  });

  it("does not claim one finding for two overlapping expected anchors", () => {
    const score = scoreEvalIdentity({
      kind: "keep-distinct",
      evalCase: {
        id: "overlapping-expected",
        expected: [
          {
            file: "src/a.ts",
            line: 4,
            line_tolerance: 5,
            min_severity: "warning",
            must_detect: true,
          },
          {
            file: "src/a.ts",
            line: 5,
            line_tolerance: 5,
            min_severity: "warning",
            must_detect: true,
          },
        ],
        steps: [{ patchPath: "a.patch", expected: [] }],
        tags: [],
      },
      trial: {
        identitySteps: [step(0, ["fp-a"], ["fnd_1"], ["new"], [baseFinding])],
      },
    });

    expect(score.passed).toBe(true);
    expect(score.naReason).toBe("insufficient detected anchors");
    expect(score.detail.anchors.map((anchor) => anchor.status)).toEqual(["pass", "na"]);
  });
});

describe("scoreEvalIdentity integration", () => {
  it("scores canned two-step identity runner output as recognize-same pass", async () => {
    const evalCase = await createTwoStepCase();
    const trial = await runEvalIdentityTrial(
      evalCase,
      {},
      {
        getFindingsForStep: async (ctx) => ({
          findings: [
            {
              ...repeatedFinding(),
              file: "src/repeated.ts",
              line: ctx.stepIndex === 0 ? 2 : 3,
              durable: {
                id: "fnd_two_step",
                classification: ctx.stepIndex === 0 ? "new" : "existing",
                status: "open",
              },
            },
          ],
        }),
      },
    );

    const score = scoreEvalIdentity({
      kind: "recognize-same",
      evalCase,
      trial,
    });

    expect(score.passed).toBe(true);
    expect(score.naReason).toBeUndefined();
    expect(score.detail.anchors.some((anchor) => anchor.status === "pass")).toBe(true);
  });

  it("turns the keep-distinct gate red when the runner reports a collapse", async () => {
    const evalCase = await loadEvalCase(join(corpusDir, "keep-distinct-in-same-symbol"));
    const kind = resolveEvalIdentityKind(evalCase)!;
    // Two defects the model reports separately but that share one fingerprint —
    // the over-collapse this gate exists to detect. Same file and quote collide
    // under v2 even when the lines differ.
    const collided = {
      severity: "warning" as const,
      file: "src/profile.ts",
      confidence: "high" as const,
      title: "Defect in syncProfile",
      body: "Something is wrong in this symbol.",
      evidence: "if (!id) return;",
    };
    const runReview = async (): Promise<ReviewResult> => ({
      sessionId: "session-collapse",
      report: {
        summary: "Two defects.",
        findings: [
          { ...collided, line: 3 },
          { ...collided, line: 13 },
        ],
      },
    });

    const trial = await runEvalIdentityTrial(
      evalCase,
      {},
      {
        getFindingsForStep: buildDiffowlGetFindingsForStep({}, withExecutor(runReview)),
      },
    );

    const score = scoreEvalIdentity({ kind, evalCase, trial });

    expect(trial.error).toBeUndefined();
    expect(score.passed).toBe(false);
    expect(score.naReason).toBeUndefined();
    expect(score.detail.anchors.some((anchor) => anchor.reason?.includes("collapsed"))).toBe(true);
  }, 30_000);

  it("does not turn lifecycle suppression into a keep-distinct failure", async () => {
    const evalCase = await loadEvalCase(join(corpusDir, "keep-distinct-in-same-symbol"));
    const kind = resolveEvalIdentityKind(evalCase)!;
    let stepIndex = 0;
    const runReview = async (): Promise<ReviewResult> => {
      const reviewStep = stepIndex++;
      return {
        sessionId: `session-lifecycle-${reviewStep}`,
        report: {
          summary: "Two distinct defects.",
          findings: [
            {
              severity: "warning",
              file: "src/profile.ts",
              line: 3,
              confidence: "high",
              title: "Missing empty-id validation",
              body: "The profile id is used without validation.",
              evidence: "if (!id) return;",
            },
            {
              severity: "warning",
              file: "src/profile.ts",
              line: reviewStep === 0 ? 10 : 13,
              confidence: "high",
              title: "Fire-and-forget profile fetch",
              body: "The profile fetch is not awaited.",
              evidence: "void fetchProfile();",
            },
          ],
        },
      };
    };
    const getFindingsForStep = buildDiffowlGetFindingsForStep({}, withExecutor(runReview));

    const trial = await runEvalIdentityTrial(
      evalCase,
      {},
      {
        getFindingsForStep: async (ctx) => {
          const review = await getFindingsForStep(ctx);
          if (ctx.stepIndex === 0) {
            const id = review.findings[1]?.durable?.id;
            if (!id) throw new Error("Expected a durable second finding.");
            await withFindingDatabase(ctx.diffOwlDir, (db) =>
              dismissFindingByLocator(
                db,
                id,
                { actor: "user", reason: "Lifecycle suppression fixture." },
                { head: null },
              ),
            );
          }
          return review;
        },
      },
    );
    const score = scoreEvalIdentity({ kind, evalCase, trial });

    expect(trial.error).toBeUndefined();
    expect(trial.identitySteps?.[1]?.preDedupFindings).toHaveLength(2);
    expect(trial.identitySteps?.[1]?.findings).toHaveLength(1);
    expect(score.passed).toBe(true);
    expect(score.naReason).toBe("lifecycle-suppressed anchors");
  }, 30_000);

  it("scores recognize-same-across-commits with matching durable ids", async () => {
    const evalCase = await loadEvalCase(join(corpusDir, "recognize-same-across-commits"));
    const kind = resolveEvalIdentityKind(evalCase)!;

    const trial = await runEvalIdentityTrial(
      evalCase,
      {},
      {
        getFindingsForStep: async ({ stepIndex }) => ({
          findings: [
            {
              severity: "warning",
              file: "src/fetch.ts",
              line: stepIndex === 0 ? 3 : 6,
              confidence: "high",
              title: "Fire-and-forget async call",
              body: "The fetch response is discarded without awaiting.",
              evidence: "void fetchUser(id);",
              durable: {
                id: "fnd_recognize_same",
                classification: stepIndex === 0 ? "new" : "existing",
                status: "open",
              },
            },
          ],
        }),
      },
    );

    const score = scoreEvalIdentity({ kind, evalCase, trial });

    expect(score.kind).toBe("recognize-same");
    expect(score.passed).toBe(true);
    expect(score.naReason).toBeUndefined();
  });
});

describe("tryScoreEvalIdentity", () => {
  it("returns undefined for non-identity cases", () => {
    expect(
      tryScoreEvalIdentity(
        { id: "x", expected: [], steps: [{ patchPath: "a.patch", expected: [] }], tags: [] },
        { trials: [{ trial: 0, identitySteps: [step(0, [], [], [], [])] }] },
      ),
    ).toBeUndefined();
  });

  it("scores when kind tag and identity steps are present", () => {
    const score = tryScoreEvalIdentity(
      {
        id: "x",
        expected: [],
        steps: twoStepEvalCase.steps,
        tags: ["identity:recognize-same"],
      },
      {
        trials: [
          {
            trial: 0,
            identitySteps: [
              step(0, ["fp-same"], ["fnd_1"], ["new"], [baseFinding]),
              step(1, ["fp-same"], ["fnd_1"], ["existing"], [{ ...baseFinding, line: 18 }]),
            ],
          },
        ],
      },
    );

    expect(score?.kind).toBe("recognize-same");
    expect(score?.passed).toBe(true);
  });

  it("scores when identity object and identity steps are present", () => {
    const score = tryScoreEvalIdentity(
      {
        id: "x",
        expected: [],
        steps: twoStepEvalCase.steps,
        tags: [],
        identity: { kind: "recognize-same" },
      },
      {
        trials: [
          {
            trial: 0,
            identitySteps: [
              step(0, ["fp-same"], ["fnd_1"], ["new"], [baseFinding]),
              step(1, ["fp-same"], ["fnd_1"], ["existing"], [{ ...baseFinding, line: 18 }]),
            ],
          },
        ],
      },
    );

    expect(score?.kind).toBe("recognize-same");
    expect(score?.passed).toBe(true);
  });

  it("skips leading trials without identity steps", () => {
    const score = tryScoreEvalIdentity(
      {
        id: "x",
        expected: [],
        steps: twoStepEvalCase.steps,
        tags: [],
        identity: { kind: "recognize-same" },
      },
      {
        trials: [
          { trial: 0, error: "stream ended", identitySteps: [] },
          {
            trial: 1,
            identitySteps: [
              step(0, ["fp-same"], ["fnd_1"], ["new"], [baseFinding]),
              step(1, ["fp-same"], ["fnd_1"], ["existing"], [{ ...baseFinding, line: 18 }]),
            ],
          },
        ],
      },
    );

    expect(score?.kind).toBe("recognize-same");
    expect(score?.passed).toBe(true);
  });
});

function step(
  stepIndex: number,
  fingerprints: string[],
  durableIds: string[],
  classifications: Array<"new" | "existing" | "regressed">,
  findings: ReviewFinding[],
  preDedupFindings?: ReviewFinding[],
): EvalIdentityStepResult {
  const result: EvalIdentityStepResult = {
    step: stepIndex,
    fingerprints,
    durableIds,
    classifications,
    findings,
  };
  if (preDedupFindings) {
    result.preDedupFindings = preDedupFindings;
  }
  return result;
}

function repeatedFinding(): ReviewFinding {
  return {
    severity: "warning",
    file: "src/repeated.ts",
    line: 4,
    confidence: "high",
    title: "Missing null check on user id",
    body: "The handler accepts an empty id without validation.",
    evidence: "if (!id) return null;",
  };
}

async function createTwoStepCase(): Promise<EvalCase> {
  const root = await mkdtemp(join(tmpdir(), "eval-identity-score-"));
  tempDirs.push(root);
  const caseDir = join(root, "identity-two-step");
  const baseDir = join(caseDir, "base", "src");
  await mkdir(baseDir, { recursive: true });
  await writeFile(join(baseDir, "repeated.ts"), "export const x = 1;\n", "utf8");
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
      target: "commit",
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
