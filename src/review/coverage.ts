import { createHash } from "node:crypto";
import { execa } from "execa";
import type { DiffOwlConfig, ReviewContextDepth } from "../config.js";
import { childEnvironment, disposableCheckoutGit } from "../git/environment.js";
import type { ReviewContextDegradation } from "./context-types.js";

export const ALL_FILES_EXCLUDED = "all-files-excluded";

/** What a review can claim about its input before its findings are reconciled. */
export interface ReviewInputCoverage {
  policySha256: string;
  inputVerified: boolean;
}

export interface ReviewCoverageEvidence extends ReviewInputCoverage {
  untrackedActionableCount: number;
}

/** Increment when review scope, prompt contract, or input interpretation changes. */
const REVIEW_POLICY_VERSION = 17;

const BOUNDED_CONTEXT_EXCERPTS = new Set<ReviewContextDegradation["code"]>([
  "changed-file-truncated",
  "file-outline-truncated",
  "ast-symbol-omitted",
  "ast-symbol-truncated",
  "related-file-truncated",
  "render-ast-symbol-omitted",
  "render-ast-symbol-truncated",
  "render-file-truncated",
  "render-reference-excerpt-omitted",
]);

export function blockingContextDegradations(
  degradations: readonly ReviewContextDegradation[],
): ReviewContextDegradation[] {
  // Excerpts supplement the complete diff under the versioned input policy.
  // Collection failures, lost diff hunks, and new degradation codes fail closed.
  return degradations.filter((degradation) => !BOUNDED_CONTEXT_EXCERPTS.has(degradation.code));
}

/**
 * Reads the checkout in `directory`. A disposable review checkout is read through its own Git
 * entry, so losing that entry fails the read instead of answering for the checkout this
 * process was started in. A live checkout is read as the caller's own Git would read it.
 */
export async function readReviewCheckout(
  directory: string,
  { disposable }: { disposable: boolean } = { disposable: false },
): Promise<{ head: string; status: string }> {
  const locks = { GIT_OPTIONAL_LOCKS: "0" };
  const git = disposable
    ? disposableCheckoutGit(directory, locks)
    : { cwd: directory, ...childEnvironment("all", locks) };
  const options = { ...git, timeout: 10_000 };
  const { stdout: head } = await execa("git", ["rev-parse", "--verify", "HEAD"], options);
  const { stdout: status } = await execa(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ],
    options,
  );
  return { head, status };
}

export type ReviewPolicyInput = ReturnType<typeof reviewPolicyInput>;

/** The effective review policy. Anything that changes review scope or judgment belongs here. */
export function reviewPolicyInput(config: DiffOwlConfig, depth: ReviewContextDepth) {
  return {
    version: REVIEW_POLICY_VERSION,
    depth,
    include: config.include,
    exclude: config.exclude,
    rules: config.rules,
    minConfidence: config.min_confidence,
    skipDocOnly: config.skip_doc_only,
    focus: config.focus,
  };
}

export function reviewPolicySha256(config: DiffOwlConfig, depth: ReviewContextDepth): string {
  return createHash("sha256")
    .update(JSON.stringify(reviewPolicyInput(config, depth)))
    .digest("hex");
}
