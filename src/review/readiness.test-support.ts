import { cp, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { removeTempDir } from "../test/helpers.js";
import { getBranchDiff, getCommitComparison } from "../git/diff.js";
import { loadConfigFromRoot } from "../config.js";
import { persistTestReview } from "../state/test-helpers.js";
import { computeDiffHash } from "../state/persist.js";
import { reviewPolicySha256 } from "./coverage.js";
import type { ReviewFinding } from "./types.js";
import { openStateDatabase, closeStateDatabase } from "../state/db.js";
import { getReviewById } from "../state/repositories/reviews.js";
import { getReviewOperationById } from "../state/repositories/review-operations.js";
import { createSingleReviewAssignment } from "./provenance.js";
import { defaultReviewPipelineDeps, runReviewPipeline } from "./run.js";
import type { ReviewTarget } from "./target.js";

export let root: string;
export let base: string;
export let head: string;
export let warnings: string[];

let template: string;
let initialBase: string;
let initialHead: string;

/** Gives every test in the calling suite its own copy of a two-commit repository. */
export function useReadinessRepository(): void {
  beforeAll(async () => {
    template = await mkdtemp(join(tmpdir(), "diffowl-readiness-template-"));
    root = template;
    await git("init", "-b", "main");
    await git("config", "user.email", "test@example.com");
    await git("config", "user.name", "Readiness Test");
    await writeFile(join(root, ".gitignore"), ".diffowl/\n");
    await writeFile(join(root, "price.ts"), "export const price = 10;\n");
    await git("add", ".");
    await git("commit", "-m", "base");
    initialBase = await git("rev-parse", "HEAD");
    await git("checkout", "-b", "feature");
    await writeFile(join(root, "price.ts"), "export const price = 12;\n");
    await git("commit", "-am", "change");
    initialHead = await git("rev-parse", "HEAD");
  });

  afterAll(() => removeTempDir(template));

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "diffowl-readiness-"));
    // Copy .git too. Tests move both branches and write state in the repository.
    await cp(template, root, { recursive: true });
    base = initialBase;
    head = initialHead;
    warnings = [];
  });

  afterEach(async () => {
    await removeTempDir(root);
  });
}

export const git = async (...args: string[]) =>
  (
    await execa("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args], {
      cwd: root,
    })
  ).stdout;

// Importing files see these bindings change but cannot assign them.
export async function recordHead(): Promise<void> {
  head = await git("rev-parse", "HEAD");
}

export async function recordBase(): Promise<void> {
  base = await git("rev-parse", "main");
}

export async function reviewBranch(
  findings: ReviewFinding[] = [],
  policySha256?: string,
  inputVerified = true,
) {
  const snapshot = await getBranchDiff("main", root);
  const effectivePolicySha256 =
    policySha256 ?? reviewPolicySha256(await loadConfigFromRoot(root), "default");
  const persisted = await persistTestReview(join(root, ".diffowl"), {
    targetKind: "base",
    targetRef: "main",
    baseCommit: base,
    mergeBaseCommit: await git("merge-base", base, head),
    targetCommit: head,
    diffHash: computeDiffHash(snapshot.diff.raw),
    model: "test/model",
    reasoning: null,
    depth: "default",
    sessionId: "test",
    summary: "Reviewed",
    findings,
    coverage: { policySha256: effectivePolicySha256, inputVerified },
  });
  return persisted.reviewId;
}

export async function reviewCommit(
  commit: string,
  {
    inputVerified = true,
    findings = [],
    policySha256,
    untracked = 0,
    legacy,
  }: {
    inputVerified?: boolean;
    findings?: ReviewFinding[];
    policySha256?: string;
    /** Findings that quoted no code, so they block readiness without an ID. */
    untracked?: number;
    /** Before schema 8 a review had no coverage row, only the report path once published. */
    legacy?: "published" | "unpublished";
  } = {},
) {
  const snapshot = await getCommitComparison(commit, root);
  const persisted = await persistTestReview(join(root, ".diffowl"), {
    targetKind: "commit",
    targetRef: commit,
    baseCommit: snapshot.baseCommit,
    targetCommit: commit,
    diffHash: computeDiffHash(snapshot.diff.raw),
    model: "another/model",
    reasoning: null,
    depth: "default",
    sessionId: "test",
    summary: "Repair reviewed",
    findings: [
      ...findings,
      ...Array.from(
        { length: untracked },
        (): ReviewFinding => ({
          file: "price.ts",
          line: 1,
          severity: "warning",
          confidence: "high",
          title: "Unquoted concern",
          body: "This finding quotes no code.",
        }),
      ),
    ],
    ...(legacy === undefined && {
      coverage: {
        policySha256: policySha256 ?? reviewPolicySha256(await loadConfigFromRoot(root), "default"),
        inputVerified,
      },
    }),
  });
  if (legacy === "published") {
    const state = await openStateDatabase(join(root, ".diffowl"));
    try {
      state.db
        .prepare("UPDATE reviews SET report_path = 'review.md' WHERE id = ?")
        .run(persisted.reviewId);
    } finally {
      closeStateDatabase(state);
    }
  }
  return persisted.reviewId;
}

export async function pipelineReview(
  findings: ReviewFinding[] = [],
  target: ReviewTarget = { kind: "base", ref: "main" },
  directory = root,
  duringReview: (
    reviewDirectory: string,
    disposableDirectory?: boolean,
    localContext?: string,
  ) => Promise<void> = async () => {},
  cancel?: AbortController,
) {
  const config = await loadConfigFromRoot(root);
  const assignment = createSingleReviewAssignment(
    {
      backend: "codex",
      requestedModel: "test",
      source: { backend: "command", model: "command" },
    },
    { kind: "backend-default" },
  );
  return runReviewPipeline(
    {
      target,
      config,
      ...(cancel && { signal: cancel.signal }),
      depth: config.context.depth,
      verbose: false,
      projectRoot: directory,
      diffOwlDir: join(root, ".diffowl"),
      timings: [],
      persistEmptyDiff: false,
      onWarning: (message) => warnings.push(message),
      executor: {
        assignment,
        async execute(options) {
          await duringReview(
            options.review.directory,
            options.review.disposableDirectory,
            options.review.localContext,
          );
          return {
            review: { report: { summary: "Reviewed", findings }, sessionId: "test" },
            timings: [],
            runtimeProvenance: {
              cohortId: null,
              reviewerId: assignment.reviewerId,
              role: "single",
              backend: "codex",
              requestedModel: "test",
              effectiveModel: "test",
              preferenceSource: { backend: "command", model: "command" },
              reasoningEffort: null,
              sessionId: "test",
              terminalOutcome: "completed",
            },
          };
        },
      },
    },
    {
      ...defaultReviewPipelineDeps,
      persistSkippedReview(dir, input) {
        const pending = defaultReviewPipelineDeps.persistSkippedReview(dir, input);
        cancel?.abort();
        return pending;
      },
      persistCanonicalReview(dir, input) {
        const pending = defaultReviewPipelineDeps.persistCanonicalReview(dir, input);
        cancel?.abort();
        return pending;
      },
    },
  );
}

export async function readManifest(reviewId: string) {
  const state = await openStateDatabase(join(root, ".diffowl"));
  try {
    const review = getReviewById(state.db, reviewId);
    if (review === undefined) throw new Error(`Missing review ${reviewId}.`);
    const operation = getReviewOperationById(state.db, review.operationId);
    if (operation === undefined) throw new Error(`Missing operation for review ${reviewId}.`);
    return operation.contextManifest;
  } finally {
    closeStateDatabase(state);
  }
}
