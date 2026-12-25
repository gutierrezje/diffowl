import { isDeepStrictEqual } from "node:util";
import { execa } from "execa";
import { loadConfigFromRoot, type ReviewContextDepth } from "../config.js";
import {
  resolveAutoMerge,
  resolveCommitRef,
  resolveDefaultBranchRef,
  withScratchObjectStore,
} from "../git/diff.js";
import { isAncestor } from "../git/reachability.js";
import { resolveSharedDiffOwlDir } from "../git/state-root.js";
import {
  readPreExistingFinding,
  recordPreExistingFinding,
  type PreExistingFinding,
  type PreExistingComparison,
  type VerificationScope,
} from "../state/pre-existing.js";
import type { FindingActor, FindingStatus, ReviewSeverity } from "../state/types.js";
import { readStateSnapshot } from "../state/read-snapshot.js";
import { type CoverageReview, readReadinessEvidence } from "../state/readiness-evidence.js";
import {
  ALL_FILES_EXCLUDED,
  blockingContextDegradations,
  readReviewCheckout,
  reviewPolicySha256,
} from "./coverage.js";
import { readReadinessQueue } from "./readiness-runtime.js";
import { isProcessLeaseAlive } from "../state/process-lease.js";
import { isPolicyChangeAcknowledged } from "../state/policy-acknowledgements.js";
import { matchRewrittenHistory } from "./rewritten-history.js";
import { policyAcceptCommand, readBasePolicy } from "./policy-change.js";
import type { ReviewExecutionPhase } from "./execution-telemetry.js";

export interface ReadinessOptions {
  projectRoot: string;
  /** Directory the query was invoked from; defaults to `projectRoot`. */
  cwd?: string;
  base?: string;
  depth?: ReviewContextDepth;
}
export type ReadinessReason =
  | "ready"
  | "missing-review"
  | "incomplete-coverage"
  | "incompatible-lineage"
  | "incompatible-policy"
  | "stale-coverage"
  | "review-pending"
  | "review-failed"
  | "dirty-worktree"
  | "finding-blocked"
  | "policy-changed-on-branch"
  | "operational-error";
const NEXT_ACTION = {
  ready: "handoff",
  "missing-review": "review-branch",
  "incomplete-coverage": "review-branch",
  "incompatible-lineage": "review-branch",
  "incompatible-policy": "review-branch",
  "stale-coverage": "review-uncovered-change",
  "review-pending": "wait",
  "review-failed": "inspect-failure",
  "dirty-worktree": "commit-or-restore",
  "finding-blocked": "disposition-findings",
  "policy-changed-on-branch": "acknowledge-policy-change",
  "operational-error": "repair-dependency",
} as const satisfies Record<ReadinessReason, string>;
type BlockingStatus = "open" | "regressed" | "deferred";

export interface ReadinessResult {
  schema_version: 1;
  result: "ready" | "not-ready" | "error";
  reason: ReadinessReason;
  exit_code: 0 | 1 | 2;
  next_action: (typeof NEXT_ACTION)[ReadinessReason];
  target: { base_commit: string; merge_base_commit: string; head_commit: string } | null;
  policy_sha256: string | null;
  /** Present when the branch's effective policy (`policy_sha256`) differs from the merge base's. */
  policy_change: { base_policy_sha256: string; acknowledged: boolean } | null;
  worktree_clean: boolean | null;
  coverage: {
    checkpoint_review_id: string | null;
    repair_review_ids: string[];
    uncovered_commits: string[];
  };
  blockers: Record<BlockingStatus | "untracked", number>;
  blocking_findings: { id: string; status: BlockingStatus; review_id: string }[];
  pre_existing_findings?: PreExistingFinding[];
  failure: ReadinessFailure | null;
  diagnostic: string | null;
}

export interface ReadinessFailure {
  source: "execution" | "hook-queue";
  kind: "failed-execution" | "abandoned-runner" | "missing-publication" | "failed-hook";
  execution_id: string | null;
  target: {
    kind: "base" | "commit" | "last-commit" | "staged" | "hook";
    base_commit: string | null;
    merge_base_commit: string | null;
    head_commit: string;
  };
  terminal_outcome:
    | "running"
    | "completed"
    | "failed"
    | "timed-out"
    | "cancelled"
    | "interrupted"
    | null;
  timestamp: string | null;
  last_phase: ReviewExecutionPhase | null;
  exit_code: number | null;
}

/** What the readiness snapshot holds about the branch beyond its blockers. */
export interface BranchEvidence {
  /** The finished branch review that reaches the most commits, or null when there is none. */
  review: {
    /** Commits that neither it nor a later review of a single commit covers. */
    unreviewedCommits: number;
    /** True when the settings excluded every changed file, so no review read anything. */
    readNothing: boolean;
    /** False when readiness needs a review against another base commit. */
    currentBase: boolean;
    /** False when DiffOwl's settings or review rules changed after it. */
    currentPolicy: boolean;
  } | null;
  /**
   * Every actionable finding a review of this branch's commits reported, newest first, and each
   * unhandled one from a rewritten commit whose code the branch still has.
   */
  findings: BranchFinding[];
}

export interface BranchFinding {
  id: string;
  /** The lifecycle status, or `pre-existing` when a verification exempts it from blocking. */
  disposition: FindingStatus | "pre-existing";
  severity: ReviewSeverity;
  title: string;
  file: string;
  line: number;
  /** Why the finding was dismissed or deferred. */
  dispositionReason: string | null;
}

export async function getReadiness(options: ReadinessOptions): Promise<ReadinessResult> {
  return (await inspectReadiness(options)).result;
}

/** Readiness and the evidence behind it, from one snapshot. `branch` is null on an error result. */
export async function getBranchReadiness(
  options: ReadinessOptions,
): Promise<{ result: ReadinessResult; branch: BranchEvidence | null }> {
  const { result, branch } = await inspectReadiness(options);
  return { result, branch };
}

export async function verifyPreExistingFinding(
  options: ReadinessOptions,
  id: string,
  evidence: PreExistingComparison,
  actor: FindingActor,
): Promise<PreExistingFinding> {
  const { result, candidates } = await inspectReadiness(options);
  if (result.result === "error") throw new Error(result.diagnostic ?? "Readiness query failed.");
  if (!result.worktree_clean)
    throw new Error("Commit or restore local changes before verifying a finding.");
  const scope = candidates.get(id);
  if (!scope)
    throw new Error("Use the full ID of an open or deferred actionable finding on this branch.");
  const recorded = await recordPreExistingFinding(
    await resolveSharedDiffOwlDir(options.projectRoot),
    scope,
    evidence,
    actor,
  );
  // A lifecycle change can race publication. Confirm the same receipt is effective before reporting success.
  const current = await getReadiness(options);
  if (current.result === "error") throw new Error(current.diagnostic ?? "Readiness query failed.");
  if (
    !current.worktree_clean ||
    !current.pre_existing_findings?.some((item) => isDeepStrictEqual(item, recorded))
  ) {
    throw new Error("The finding or checkout changed during verification. Query readiness again.");
  }
  return recorded;
}

async function inspectReadiness(options: ReadinessOptions) {
  const candidates = new Map<string, VerificationScope>();
  const result: ReadinessResult = {
    schema_version: 1,
    result: "not-ready",
    reason: "missing-review",
    exit_code: 1,
    next_action: "review-branch",
    target: null,
    policy_sha256: null,
    policy_change: null,
    worktree_clean: null,
    coverage: { checkpoint_review_id: null, repair_review_ids: [], uncovered_commits: [] },
    blockers: { open: 0, regressed: 0, deferred: 0, untracked: 0 },
    blocking_findings: [],
    failure: null,
    diagnostic: null,
  };
  try {
    const checkout = await readReviewCheckout(options.projectRoot);
    result.worktree_clean = checkout.status === "";
    const queue = await readReadinessQueue(options.projectRoot);
    const base = await resolveCommitRef(
      options.base ?? (await resolveDefaultBranchRef(options.projectRoot)),
      options.projectRoot,
    );
    const { head } = checkout;
    const { stdout: mergeBase } = await execa("git", ["merge-base", base, head], {
      cwd: options.projectRoot,
    });
    const target = { base_commit: base, merge_base_commit: mergeBase, head_commit: head };
    result.target = target;
    const config = await loadConfigFromRoot(options.projectRoot);
    const policy = reviewPolicySha256(config, options.depth ?? config.context.depth);
    result.policy_sha256 = policy;
    const { stdout: history } = await execa(
      "git",
      ["rev-list", "--parents", `${mergeBase}..${head}`],
      { cwd: options.projectRoot },
    );
    const ancestry = new Map(
      history
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [commit, ...commitParents] = line.split(" ");
          return [commit!, commitParents] as const;
        }),
    );
    const parents = new Map<string, string | null>();
    let cursor: string | null = head;
    while (cursor !== null && ancestry.has(cursor)) {
      const parent: string | null = ancestry.get(cursor)?.[0] ?? null;
      parents.set(cursor, parent);
      cursor = parent;
    }
    const inHistory = (commit: string) => ancestry.has(commit) || commit === head;
    const rewritten = matchRewrittenHistory(options.projectRoot, target);
    /** Findings that only a rewritten commit's review reported. */
    let carried: { id: string; headCommit: string }[] = [];
    const stateDir = await resolveSharedDiffOwlDir(options.projectRoot);
    const basePolicy = await readBasePolicy(options.cwd ?? options.projectRoot, mergeBase);
    if (basePolicy.sha256 !== policy) {
      result.policy_change = {
        base_policy_sha256: basePolicy.sha256,
        acknowledged: await isPolicyChangeAcknowledged(stateDir, {
          base_policy_sha256: basePolicy.sha256,
          branch_policy_sha256: policy,
        }),
      };
    }
    // Publish finding details only after the database and receipt reads agree.
    const blocking: ReadinessResult["blocking_findings"] = [];
    const verifiedFindings: PreExistingFinding[] = [];
    const branchFindings: BranchFinding[] = [];
    const evidence = await readStateSnapshot(
      stateDir,
      readReadinessEvidence,
      async ({ findings }) => {
        // Newest first, so a later review of the same commit replaces an earlier report.
        const reports = new Set<string>();
        const committed = findings.flatMap(({ headCommit, ...finding }) => {
          const report = `${finding.id} ${headCommit}`;
          if (finding.targetKind === "staged" || headCommit === null || reports.has(report))
            return [];
          reports.add(report);
          return [{ ...finding, headCommit }];
        });
        const reported = new Map(
          committed
            .filter(({ headCommit }) => inHistory(headCommit))
            .reverse()
            .map((finding) => [finding.id, finding]),
        );
        // A rewrite removes the reviewed commit from the history, not the defect from the code.
        carried = await rewritten.selectFindings(
          committed.filter((finding) => {
            if (finding.severity === "info") return false;
            if (finding.status === "fixed" || finding.status === "dismissed") return false;
            // The history's own report stands, unless a later one raised it from informational.
            const own = reported.get(finding.id);
            return (
              own === undefined ||
              (own.severity === "info" && own.observationId < finding.observationId)
            );
          }),
        );
        const seen = new Set<string>();
        for (const finding of committed) {
          if (seen.has(finding.id) || !(inHistory(finding.headCommit) || carried.includes(finding)))
            continue;
          seen.add(finding.id);
          if (finding.severity === "info") continue;
          const branchFinding: BranchFinding = {
            id: finding.id,
            disposition: finding.status,
            severity: finding.severity,
            title: finding.title,
            file: finding.file,
            line: finding.line,
            dispositionReason:
              finding.status === "dismissed" || finding.status === "deferred"
                ? finding.statusReason
                : null,
          };
          branchFindings.push(branchFinding);
          if (finding.status === "fixed" || finding.status === "dismissed") continue;
          if (finding.status !== "regressed") {
            const scope: VerificationScope = {
              id: finding.id,
              status: finding.status,
              review_id: finding.reviewId,
              observation_id: finding.observationId,
              event_id: finding.eventId,
              ...target,
              policy_sha256: policy,
            };
            candidates.set(finding.id, scope);
            const verified = await readPreExistingFinding(stateDir, scope);
            if (verified) {
              verifiedFindings.push(verified);
              branchFinding.disposition = "pre-existing";
              continue;
            }
          }
          blocking.push({
            id: finding.id,
            status: finding.status,
            review_id: finding.reviewId,
          });
        }
      },
    );
    result.blocking_findings = blocking;
    for (const finding of blocking) result.blockers[finding.status]++;
    if (verifiedFindings.length > 0) result.pre_existing_findings = verifiedFindings;
    const reviews = evidence?.reviews ?? [];
    const merges = await classifyMerges(options.projectRoot, ancestry, parents, base);
    const forwardBases =
      mergeBase === base
        ? await findForwardBases(options.projectRoot, reviews, parents, head, base)
        : new Set<string>();
    const selected = selectCoverage(reviews, policy, result.target, parents, merges, forwardBases);
    result.coverage = selected.coverage;
    let reason: ReadinessReason = selected.reason;
    let coverageDiagnostic: string | null = null;
    const valid = selected.valid;
    let carriedUntracked = 0;
    for (const review of reviews) {
      const count = review.untrackedActionableCount ?? 0;
      if (count === 0 || review.headCommit === null) continue;
      if (!inHistory(review.headCommit)) {
        const { reviewFileFilter } = await import("./context.js");
        const from = review.mergeBaseCommit ?? review.baseCommit;
        const includes = reviewFileFilter(config);
        if (!(await rewritten.keepsWholeChange(from, review.headCommit, includes))) continue;
        carriedUntracked += count;
      }
      result.blockers.untracked += count;
    }
    let pending = false;
    let failure: ReadinessFailure | null = null;
    const compatible = valid.filter((review) =>
      review.targetKind === "base"
        ? review.baseCommit === base && review.mergeBaseCommit === mergeBase
        : review.headCommit !== null && review.baseCommit === ancestry.get(review.headCommit)?.[0],
    );
    const superseded = (commit: string, createdAt: string, branchReview = false) =>
      compatible.some(
        (review) =>
          review.createdAt >= createdAt &&
          (review.targetKind === "base"
            ? containsCommit(ancestry, commit, review.headCommit)
            : !branchReview && review.headCommit === commit),
      );
    // A commit is covered when the checkpoint reached it, when it is on the chain, or when a merge
    // on the chain brought it in: reachable from the merge but not from its first parent.
    const { chain } = selected;
    const reachedByCheckpoint = new Set<string>();
    for (const pending = chain === null ? [] : [chain.checkpointHead]; pending.length > 0; ) {
      const commit = pending.pop()!;
      if (reachedByCheckpoint.has(commit)) continue;
      reachedByCheckpoint.add(commit);
      pending.push(...(ancestry.get(commit) ?? []));
    }
    const covered = (commit: string) =>
      chain !== null &&
      (chain.commits.has(commit) ||
        reachedByCheckpoint.has(commit) ||
        [...chain.commits].some(
          (merge) =>
            (ancestry.get(merge)?.length ?? 0) > 1 &&
            containsCommit(ancestry, commit, merge) &&
            !containsCommit(ancestry, commit, parents.get(merge) ?? null),
        ));
    for (const execution of evidence?.executions ?? []) {
      const commit = execution.input.headCommit;
      if (
        execution.input.targetKind === "staged" ||
        commit === null ||
        (!ancestry.has(commit) && commit !== head)
      )
        continue;
      if (execution.input.targetKind === "base" && execution.input.baseCommit !== base) continue;
      // A clean merge of the base needs no review, so an old attempt at it cannot block.
      if (execution.input.targetKind !== "base" && merges.get(commit)?.kind === "clean-base")
        continue;
      if (execution.outcome === "running") {
        if (execution.ownerLease !== null && (await isProcessLeaseAlive(execution.ownerLease)))
          pending = true;
        else {
          failure = chooseReadinessFailure(
            failure,
            executionFailure(execution, "abandoned-runner", commit),
          );
        }
      } else {
        const replaced = superseded(
          commit,
          execution.createdAt,
          execution.input.targetKind === "base",
        );
        if (replaced) continue;
        if (execution.outcome !== "completed") {
          failure = chooseReadinessFailure(
            failure,
            executionFailure(execution, "failed-execution", commit),
          );
          continue;
        }
        const publication = reviews.find((review) => review.sourceExecutionId === execution.id);
        if (publication === undefined || publication.published !== 1) {
          failure = chooseReadinessFailure(
            failure,
            executionFailure(execution, "missing-publication", commit),
          );
          continue;
        }
        // Another policy or unverified input only voids this publication's coverage claim; its
        // findings still block through the ledger and its untracked count. Verified coverage of
        // the same commit supplies the claim, in whichever order the reviews finished, e.g. a late
        // hook review after a rebase (#258). Without a coverage row (before schema 8) nothing
        // accounts for its untracked findings, so it cannot be set aside.
        if (publication.untrackedActionableCount !== null && covered(commit)) continue;
        if (publication.policySha256 !== policy) {
          if (reason !== "incomplete-coverage") reason = "incompatible-policy";
        } else if (publication.inputVerified !== 1) {
          reason = "incomplete-coverage";
          coverageDiagnostic ??= describeIncompleteCoverage(publication);
        }
      }
    }
    if (Object.values(result.blockers).some((count) => count > 0)) reason = "finding-blocked";
    if (checkout.status !== "") reason = "dirty-worktree";
    if (failure !== null) reason = "review-failed";
    if (JSON.stringify(queue) !== JSON.stringify(await readReadinessQueue(options.projectRoot))) {
      throw new Error("Review queue changed during the readiness query. Query again.");
    }
    for (const queuedFailure of queue.failed) {
      if (!ancestry.has(queuedFailure.commit) && queuedFailure.commit !== head) continue;
      if (merges.get(queuedFailure.commit)?.kind === "clean-base") continue;
      if (superseded(queuedFailure.commit, queuedFailure.timestamp)) pending = true;
      else {
        reason = "review-failed";
        failure = chooseReadinessFailure(
          failure,
          failureForHook(queuedFailure.commit, queuedFailure.timestamp, queuedFailure.exitCode),
        );
      }
    }
    if (pending || queue.pending.some((commit) => ancestry.has(commit) || commit === head))
      reason = "review-pending";
    const after = await readReviewCheckout(options.projectRoot);
    const baseAfter = await resolveCommitRef(
      options.base ?? (await resolveDefaultBranchRef(options.projectRoot)),
      options.projectRoot,
    );
    const configAfter = await loadConfigFromRoot(options.projectRoot);
    if (JSON.stringify(checkout) !== JSON.stringify(after) || baseAfter !== base) {
      throw new Error("Git inputs changed during the readiness query. Query again.");
    }
    if (reviewPolicySha256(configAfter, options.depth ?? configAfter.context.depth) !== policy) {
      throw new Error("Review policy changed during the readiness query. Query again.");
    }
    // Only gates an otherwise-ready result: other reasons already block handoff, and the
    // policy_change field keeps the difference visible while they are repaired.
    result.failure = reason === "review-failed" ? failure : null;
    result.diagnostic =
      reason === "review-failed" && failure !== null
        ? describeReadinessFailure(failure)
        : reason === "incomplete-coverage"
          ? (coverageDiagnostic ?? selected.diagnostic)
          : reason === "finding-blocked"
            ? describeCarriedBlockers(
                carried.filter(({ id }) => blocking.some((finding) => finding.id === id)),
                carriedUntracked,
              )
            : null;
    if (reason === "ready" && result.policy_change !== null && !result.policy_change.acknowledged) {
      reason = "policy-changed-on-branch";
      result.diagnostic = describePolicyChange(
        result.policy_change.base_policy_sha256,
        policy,
        policyAcceptCommand(base, options.depth),
      );
    }
    const branch: BranchEvidence = {
      review:
        chain === null
          ? findLatestReview(
              reviews,
              policy,
              result.target,
              ancestry,
              parents,
              merges,
              forwardBases,
            )
          : {
              unreviewedCommits: result.coverage.uncovered_commits.length,
              readNothing: readNothing(reviews, [
                result.coverage.checkpoint_review_id,
                ...result.coverage.repair_review_ids,
              ]),
              currentBase: true,
              currentPolicy: true,
            },
      findings: branchFindings,
    };
    return { result: withReason(result, reason), candidates, branch };
  } catch (error) {
    result.diagnostic = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
    return { result: withReason(result, "operational-error"), candidates, branch: null };
  }
}

type ReadinessExecution = ReturnType<typeof readReadinessEvidence>["executions"][number];

function executionFailure(
  execution: ReadinessExecution,
  kind: Exclude<ReadinessFailure["kind"], "failed-hook">,
  commit: string,
): ReadinessFailure {
  return {
    source: "execution",
    kind,
    execution_id: boundedExecutionId(execution.id),
    target: {
      kind: execution.input.targetKind,
      base_commit: boundedCommitId(execution.input.baseCommit),
      merge_base_commit: boundedCommitId(execution.input.mergeBaseCommit),
      head_commit: commit,
    },
    terminal_outcome: execution.outcome,
    timestamp: normalizeFailureTimestamp(execution.updatedAt),
    last_phase: execution.telemetry?.terminal?.phase ?? execution.telemetry?.activePhase ?? null,
    exit_code: null,
  };
}

function failureForHook(commit: string, timestamp: string, exitCode: number): ReadinessFailure {
  return {
    source: "hook-queue",
    kind: "failed-hook",
    execution_id: null,
    target: {
      kind: "hook",
      base_commit: null,
      merge_base_commit: null,
      head_commit: commit,
    },
    terminal_outcome: null,
    timestamp: normalizeFailureTimestamp(timestamp),
    last_phase: null,
    exit_code: exitCode,
  };
}

function chooseReadinessFailure(
  current: ReadinessFailure | null,
  candidate: ReadinessFailure,
): ReadinessFailure {
  if (current === null) return candidate;
  if (
    current.target.head_commit === candidate.target.head_commit &&
    current.source !== candidate.source
  )
    return current.source === "execution" ? current : candidate;
  const currentTimestamp = current.timestamp ?? "";
  const candidateTimestamp = candidate.timestamp ?? "";
  if (candidateTimestamp !== currentTimestamp) {
    return candidateTimestamp > currentTimestamp ? candidate : current;
  }
  if (current.source !== candidate.source)
    return current.source === "execution" ? current : candidate;
  return candidate.target.head_commit < current.target.head_commit ? candidate : current;
}

function normalizeFailureTimestamp(value: string | null): string | null {
  if (value === null) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
}

function boundedExecutionId(value: string): string | null {
  return /^exe_[a-zA-Z0-9_-]{1,124}$/.test(value) ? value : null;
}

function boundedCommitId(value: string | null): string | null {
  return value !== null && /^[0-9a-f]{40,64}$/.test(value) ? value : null;
}

function describeReadinessFailure(failure: ReadinessFailure): string {
  const time = failure.timestamp ?? "unknown time";
  const phase = failure.last_phase ?? "unknown phase";
  const executionId = failure.execution_id ?? "unknown execution";
  const base =
    failure.target.kind === "base" && failure.target.base_commit !== null
      ? ` from base ${failure.target.base_commit} (merge base ${failure.target.merge_base_commit ?? "unknown"})`
      : "";
  const target = `${failure.target.kind} target ${failure.target.head_commit}${base}`;
  switch (failure.kind) {
    case "failed-execution":
      return `Review execution ${executionId} for ${target} ended with ${failure.terminal_outcome ?? "unknown outcome"} at ${time}; last phase: ${phase}.`;
    case "abandoned-runner":
      return `Review execution ${executionId} for ${target} was last reported running at ${time}; last phase: ${phase}. No live owner or terminal result is recorded.`;
    case "missing-publication":
      return `Review execution ${executionId} for ${target} completed at ${time}; last phase: ${phase}. No published review is recorded.`;
    case "failed-hook":
      return `Hook queue item for commit ${failure.target.head_commit} failed at ${time} with exit code ${failure.exit_code ?? "unknown"}. No execution ID or phase is available.`;
  }
}

/**
 * How a first-parent merge on the branch is covered (#242). A merge commit's review covers only
 * the merge's own changes, so a merge of base history needs that review (or nothing when Git's
 * automatic merge equals the commit), while a merge of other history needs a branch review.
 */
type MergeCoverage =
  | { kind: "clean-base" | "base"; mergesBaseTip: boolean }
  | { kind: "outside-base"; cause: string };

async function classifyMerges(
  cwd: string,
  ancestry: Map<string, readonly string[]>,
  parents: Map<string, string | null>,
  base: string,
): Promise<Map<string, MergeCoverage>> {
  const candidates = [...parents.keys()].flatMap((commit) => {
    const [first, second, ...rest] = ancestry.get(commit) ?? [];
    // Octopus merges keep first-parent review scope, like ordinary commits.
    return first === undefined || second === undefined || rest.length > 0
      ? []
      : [{ commit, first, second }];
  });
  if (candidates.length === 0) return new Map();
  // Readiness is read-only, so synthesized merges go to a scratch object store.
  const classified = await withScratchObjectStore(cwd, (env) =>
    Promise.all(
      candidates.map(
        async ({ commit, first, second }) =>
          [commit, await classifyMerge(cwd, env, commit, first, second, base)] as const,
      ),
    ),
  );
  return new Map(classified);
}

async function classifyMerge(
  cwd: string,
  env: NodeJS.ProcessEnv,
  commit: string,
  first: string,
  second: string,
  base: string,
): Promise<MergeCoverage> {
  try {
    if (!(await isAncestor(cwd, second, base))) {
      return { kind: "outside-base", cause: "it brings in history outside the base" };
    }
    const [{ stdout: tree }, autoMerge] = await Promise.all([
      execa("git", ["rev-parse", `${commit}^{tree}`], { cwd }),
      resolveAutoMerge(first, second, cwd, env),
    ]);
    // A conflicted merge always needs review, even when its result matches one side.
    const clean = !autoMerge.conflicted && autoMerge.tree === tree;
    return { kind: clean ? "clean-base" : "base", mergesBaseTip: second === base };
  } catch (error) {
    // Shallow history or an old Git cannot classify the merge; only a branch review covers it.
    const message = error instanceof Error ? error.message : String(error);
    return { kind: "outside-base", cause: `it could not be classified (${message.slice(0, 200)})` };
  }
}

/** Checkpoint bases on this branch that the current base descends from. */
async function findForwardBases(
  cwd: string,
  reviews: CoverageReview[],
  parents: Map<string, string | null>,
  head: string,
  base: string,
): Promise<Set<string>> {
  const candidates = new Set(
    reviews
      .filter(
        (review) =>
          review.targetKind === "base" &&
          review.baseCommit !== null &&
          review.headCommit !== null &&
          (parents.has(review.headCommit) || review.headCommit === head),
      )
      .map((review) => review.baseCommit!),
  );
  const forward = await Promise.all(
    [...candidates].map(async (candidate) =>
      candidate === base || (await isAncestor(cwd, candidate, base)) ? candidate : undefined,
    ),
  );
  return new Set(forward.filter((candidate) => candidate !== undefined));
}

function selectCoverage(
  reviews: CoverageReview[],
  policy: string,
  target: NonNullable<ReadinessResult["target"]>,
  parents: Map<string, string | null>,
  merges: Map<string, MergeCoverage>,
  forwardBases: Set<string>,
) {
  let coverage: ReadinessResult["coverage"] = {
    checkpoint_review_id: null,
    repair_review_ids: [],
    uncovered_commits: [],
  };
  // The selected checkpoint's head and the first-parent commits after it that its chain covers:
  // repairs and clean base merges.
  let chain: { checkpointHead: string; commits: Set<string> } | null = null;
  const { base_commit: base, merge_base_commit: mergeBase, head_commit: head } = target;
  const valid = reviews.filter(
    (review) => review.policySha256 === policy && isFinishedReview(review),
  );
  const branchReviews = valid.filter(
    (review) =>
      review.targetKind === "base" &&
      review.headCommit !== null &&
      (parents.has(review.headCommit) || review.headCommit === head) &&
      ((review.baseCommit === base && review.mergeBaseCommit === mergeBase) ||
        // A checkpoint against an older base carries over once the branch has merged the
        // current base; the walk below still requires coverage of every merge on the way.
        (mergeBase === base && review.baseCommit !== null && forwardBases.has(review.baseCommit))),
  );
  let blockingMerge: { commit: string; cause: string } | null = null;
  let reason: ReadinessReason = reviews.length === 0 ? "missing-review" : "incomplete-coverage";
  let diagnostic: string | null = null;
  const allBranchReviews = reviews.filter((review) => review.targetKind === "base");
  if (allBranchReviews.length > 0) {
    const exactBranchReviews = allBranchReviews.filter(
      (review) =>
        review.baseCommit === base &&
        review.mergeBaseCommit === mergeBase &&
        review.headCommit !== null &&
        (parents.has(review.headCommit) || review.headCommit === head),
    );
    const incomplete = exactBranchReviews.find((review) => isIncompleteCoverage(review, policy));
    reason = exactBranchReviews.length > 0 ? "incompatible-policy" : "incompatible-lineage";
    if (incomplete !== undefined) {
      reason = "incomplete-coverage";
      diagnostic = describeIncompleteCoverage(incomplete);
    }
  }
  for (const checkpoint of branchReviews) {
    const walk = walkToCheckpoint(head, checkpoint.headCommit!, valid, parents, merges);
    if (walk.blockedBy !== null) blockingMerge ??= walk.blockedBy;
    const carried = checkpoint.baseCommit !== base || checkpoint.mergeBaseCommit !== mergeBase;
    // A moved base carries a checkpoint only through a merge of exactly that base.
    if (walk.blockedBy !== null || (carried && !walk.mergedBase)) continue;
    if (
      coverage.checkpoint_review_id === null ||
      walk.uncovered.length < coverage.uncovered_commits.length
    ) {
      coverage = {
        checkpoint_review_id: checkpoint.id,
        repair_review_ids: walk.repairs,
        uncovered_commits: walk.uncovered,
      };
      chain = { checkpointHead: checkpoint.headCommit!, commits: new Set(walk.covered) };
      reason = walk.reached && walk.uncovered.length === 0 ? "ready" : "stale-coverage";
    }
    if (reason === "ready") break;
  }
  if (blockingMerge !== null && coverage.checkpoint_review_id === null) {
    reason = "incomplete-coverage";
    diagnostic = `Merge ${blockingMerge.commit} cannot extend coverage because ${blockingMerge.cause}. A merge commit review covers only the merge's own changes, so run a full branch review.`;
  }
  return { coverage, chain, reason, valid, diagnostic };
}

interface CheckpointWalk {
  reached: boolean;
  /** A merge of history from outside the base, which only a new branch review can cover. */
  blockedBy: { commit: string; cause: string } | null;
  /** Commits after the checkpoint that need no further review: repairs and clean base merges. */
  covered: string[];
  uncovered: string[];
  /** Reviews of single commits after the checkpoint, oldest first. */
  repairs: string[];
  /** Whether the branch merged the current base at the checkpoint or after it. */
  mergedBase: boolean;
}

/** Follows first parents from `head` back to a branch review's head and finds what covers each. */
function walkToCheckpoint(
  head: string,
  checkpointHead: string,
  reviews: CoverageReview[],
  parents: Map<string, string | null>,
  merges: Map<string, MergeCoverage>,
): CheckpointWalk {
  const checkpointMerge = merges.get(checkpointHead);
  const walk: CheckpointWalk = {
    reached: false,
    blockedBy: null,
    covered: [],
    uncovered: [],
    repairs: [],
    // A checkpoint at the base merge itself reviewed everything that merge brought in.
    mergedBase: checkpointMerge?.kind !== "outside-base" && checkpointMerge?.mergesBaseTip === true,
  };
  let cursor: string | null = head;
  while (cursor !== null && cursor !== checkpointHead) {
    const commit: string = cursor;
    const parent = parents.get(commit);
    const merge = merges.get(commit);
    if (merge?.kind === "outside-base") {
      walk.blockedBy = { commit, cause: merge.cause };
      return walk;
    }
    if (merge?.mergesBaseTip) walk.mergedBase = true;
    const repair =
      merge?.kind === "clean-base"
        ? undefined
        : reviews.find(
            (review) =>
              (review.targetKind === "commit" || review.targetKind === "last-commit") &&
              review.headCommit === commit &&
              review.baseCommit === parent,
          );
    if (repair !== undefined) walk.repairs.unshift(repair.id);
    if (repair !== undefined || merge?.kind === "clean-base") walk.covered.push(commit);
    else walk.uncovered.unshift(commit);
    cursor = parent ?? null;
  }
  walk.reached = cursor === checkpointHead;
  return walk;
}

/**
 * What a finished review says about the branch when none counts toward readiness, because the base
 * or the policy changed after it. Only a review of the branch from its start qualifies.
 */
function findLatestReview(
  reviews: CoverageReview[],
  policy: string,
  target: NonNullable<ReadinessResult["target"]>,
  ancestry: Map<string, readonly string[]>,
  parents: Map<string, string | null>,
  merges: Map<string, MergeCoverage>,
  forwardBases: Set<string>,
): BranchEvidence["review"] {
  // A review that read nothing says nothing once the settings that excluded every file change.
  const finished = reviews.filter(
    (review) =>
      isFinishedReview(review) && (review.skippedReason === null || review.policySha256 === policy),
  );
  let latest: BranchEvidence["review"] = null;
  for (const review of finished) {
    if (
      review.targetKind !== "base" ||
      review.headCommit === null ||
      review.mergeBaseCommit === null ||
      // It ends before the branch starts, such as a review of the parent branch in a stack.
      (!parents.has(review.headCommit) && review.headCommit !== target.head_commit) ||
      // It starts partway through the branch, such as a review against `HEAD~1`.
      ancestry.has(review.mergeBaseCommit)
    )
      continue;
    const walk = walkToCheckpoint(target.head_commit, review.headCommit, finished, parents, merges);
    if (!walk.reached) continue;
    const unreviewedCommits = walk.uncovered.length;
    if (latest !== null && latest.unreviewedCommits <= unreviewedCommits) continue;
    latest = {
      unreviewedCommits,
      readNothing: readNothing(reviews, [review.id, ...walk.repairs]),
      // A branch that has merged the base needs only that merge reviewed, which the walk counts.
      // Containing the base is not enough: a stacked branch does so without ever being compared
      // with it.
      currentBase:
        review.baseCommit === target.base_commit ||
        (walk.mergedBase && review.baseCommit !== null && forwardBases.has(review.baseCommit)),
      currentPolicy: review.policySha256 === policy,
    };
  }
  return latest;
}

function readNothing(reviews: CoverageReview[], ids: (string | null)[]): boolean {
  return !reviews.some((review) => ids.includes(review.id) && review.skippedReason === null);
}

function isFinishedReview(review: CoverageReview): boolean {
  return (
    review.inputVerified === 1 &&
    ((review.outcome === "completed" && review.skippedReason === null) ||
      (review.sourceExecutionId === null && review.skippedReason === ALL_FILES_EXCLUDED))
  );
}

function describeCarriedBlockers(
  findings: { id: string; headCommit: string }[],
  untracked: number,
): string | null {
  const concerns = [
    ...findings.map(({ id, headCommit }) => `${id} (reported on ${headCommit.slice(0, 12)})`),
    ...(untracked > 0 ? [`${untracked} reported concern(s) that quoted no code`] : []),
  ];
  return concerns.length === 0
    ? null
    : `Reviewed commits are no longer in this branch's history, but the branch still has the change they flagged: ${concerns.join(", ")}. A later review that omits a finding does not resolve it.`;
}

function describePolicyChange(basePolicy: string, branchPolicy: string, command: string): string {
  return (
    `The branch's review policy (${branchPolicy}) differs from the merge base's (${basePolicy}). ` +
    `A person must review the change and run this in a terminal: ${command}. An agent must not acknowledge it.`
  );
}

function isIncompleteCoverage(review: CoverageReview, policy: string): boolean {
  return (
    review.policySha256 === policy &&
    review.inputVerified !== 1 &&
    review.outcome === "completed" &&
    review.skippedReason === null
  );
}

function describeIncompleteCoverage(review: CoverageReview): string {
  const blocking =
    review.contextManifest === null
      ? []
      : blockingContextDegradations(review.contextManifest.degradationCounts);
  const missing =
    blocking.length > 0
      ? blocking.map((degradation) => `${degradation.code}=${degradation.count}`).join(", ")
      : review.contextManifest === null
        ? "captured context manifest unavailable"
        : "checkout or captured input was not verified";
  return `Review ${review.id} lacks required input coverage: ${missing}. Repair the input before retrying.`;
}

function containsCommit(
  ancestry: Map<string, string[]>,
  ancestor: string,
  descendant: string | null,
): boolean {
  const pending = descendant === null ? [] : [descendant];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const commit = pending.pop()!;
    if (commit === ancestor) return true;
    if (visited.has(commit)) continue;
    visited.add(commit);
    pending.push(...(ancestry.get(commit) ?? []));
  }
  return false;
}

function withReason(result: ReadinessResult, reason: ReadinessReason): ReadinessResult {
  return {
    ...result,
    reason,
    result: reason === "ready" ? "ready" : reason === "operational-error" ? "error" : "not-ready",
    exit_code: reason === "ready" ? 0 : reason === "operational-error" ? 2 : 1,
    next_action: NEXT_ACTION[reason],
  };
}
