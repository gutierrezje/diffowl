import { execa } from "execa";
import { containsCommit, isAncestor } from "../git/reachability.js";
import type { CoverageReview, ReadinessEvidence } from "../state/readiness-evidence.js";
import { ALL_FILES_EXCLUDED } from "./coverage.js";
import { rangeKey, replayChanges, type CommitRange } from "./replay.js";
import { listChangedPaths, listMissingPaths } from "./rewritten-history.js";

export type CommitGraph = Map<string, readonly string[]>;

/** A finished review of a whole branch, under the current policy, that this branch can rely on. */
export interface StandingReview {
  review: CoverageReview;
  range: CommitRange;
  /** The newest commit of this branch that makes exactly the change the review read. */
  commit: string;
  /** Commits the review read, with their parents, if its head is no longer in the history. */
  replaced: CommitGraph;
}

export interface BranchReviews {
  /** Newest first. */
  standing: StandingReview[];
  /** Branch reviews, under any policy, that read all of this branch up to one of its commits. */
  own: Set<CoverageReview>;
  /**
   * The commit of this branch that an attempt is about, by execution ID. Attempts that are absent
   * answer another query, such as one about a stack's parent.
   */
  attempts: Map<string, string>;
  /** The commit of this branch that has what a commit changed, or null for other work. */
  locate(commit: string): string | null;
  /** A finding whose recorded fix the branch lacks, which kept a review from standing. */
  undoneFix: string | null;
  replayFailure: string | null;
}

interface Branch {
  base: string;
  mergeBase: string;
  head: string;
  /** Every commit after the merge base. */
  ancestry: CommitGraph;
  /** The first-parent chain, newest first. */
  chain: string[];
}

/** Finds the reviews and attempts of this branch, including before a rewrite or a base move. */
export async function matchBranchReviews(
  cwd: string,
  { reviews, executions, findings }: ReadinessEvidence,
  branch: Branch,
  {
    policy,
    includes,
    queued,
  }: {
    policy: string;
    includes: (path: string) => boolean;
    /** Commits whose hook review is waiting or failed. */
    queued: string[];
  },
): Promise<BranchReviews> {
  const { base, mergeBase, head, ancestry, chain } = branch;
  const onBranch = (commit: string) => ancestry.has(commit) || commit === head;
  const mergeBases = new Map<string, string>();
  /** Whether the range starts where this branch does, as seen from one of its commits. */
  const isOwn = async ({ from, to }: CommitRange) => {
    if (!onBranch(to)) return false;
    // The merge base differs for a commit from before the branch merged the base.
    const start =
      mergeBases.get(to) ??
      (containsCommit(ancestry, mergeBase, to)
        ? mergeBase
        : (await execa("git", ["merge-base", base, to], { cwd })).stdout);
    mergeBases.set(to, start);
    return start === from;
  };
  const replay = (changes: Parameters<typeof replayChanges>[2]) =>
    replayChanges(cwd, { onto: mergeBase, commits: chain }, changes, includes);

  const own = new Set<CoverageReview>();
  const usable: { review: CoverageReview; range: CommitRange }[] = [];
  for (const review of reviews) {
    const range = rangeOf(review);
    if (range === null) continue;
    if (chain.includes(range.to) && (await isOwn(range))) own.add(review);
    if (review.policySha256 === policy && isFinishedReview(review)) usable.push({ review, range });
  }
  const unfinished = executions.flatMap(({ input, outcome }) => {
    const range = outcome === "completed" ? null : rangeOf(input);
    return range === null ? [] : [range];
  });
  const changes = await replay([...usable.map(({ range }) => range), ...unfinished]);

  const commitsByRange = new Map<string, Promise<CommitGraph>>();
  const readCommits = (range: CommitRange) => {
    const commits = commitsByRange.get(rangeKey(range)) ?? listCommits(cwd, range);
    commitsByRange.set(rangeKey(range), commits);
    return commits;
  };
  const candidates = usable.flatMap(({ review, range }) => {
    const commit = changes.find(range) ?? (own.has(review) ? range.to : null);
    return commit === null ? [] : [{ review, range, commit }];
  });
  // A review that reads the branch as it is now needs nothing from other versions of the branch.
  const carried = candidates.filter(
    ({ range, commit }) => commit !== range.to || range.from !== mergeBase || !onBranch(range.to),
  );
  const read = new Set<string>();
  for (const { range } of carried)
    for (const commit of (await readCommits(range)).keys()) read.add(commit);

  // A review can carry over several rewrites. What came up on the versions between them is still
  // about this branch, so place it by content too, like the review itself.
  const since = carried.map(({ review }) => review.createdAt).sort()[0];
  const recent = since === undefined ? [] : findings.filter((finding) => isRecent(finding, since));
  const files = recent.map(({ file }) => file);
  const [changed, missing] =
    files.length === 0
      ? [new Set<string>(), new Set<string>()]
      : await Promise.all([
          listChangedPaths(cwd, mergeBase, head),
          listMissingPaths(cwd, head, files),
        ]);
  const related = recent.filter(
    ({ headCommit, file }) =>
      onBranch(headCommit!) || read.has(headCommit!) || changed.has(file) || missing.has(file),
  );
  const elsewhere =
    since === undefined
      ? []
      : [
          ...related.map(({ headCommit }) => headCommit),
          ...executions
            .filter(({ outcome, createdAt }) => outcome !== "completed" && createdAt >= since)
            .map(({ input }) => input.headCommit),
          ...queued,
        ].filter((commit) => commit !== null && !onBranch(commit));
  const fixes = related.flatMap(({ status, statusCommit }) =>
    // Decisions from older versions can name the commit in any form, or not at all.
    status === "fixed" && /^[0-9a-f]{40,64}$/.test(statusCommit ?? "") ? [statusCommit!] : [],
  );
  const places = await replay([...elsewhere, ...fixes].map((to) => ({ from: null, to: to! })));
  const place = (commit: string) => places.find({ from: null, to: commit });

  /**
   * A branch that went back to what a review read has also undone later fixes, and the state still
   * says fixed. A new review can tell, so the old one must not stand there.
   */
  const findUndoneFix = async (createdAt: string, range: CommitRange, commit: string) => {
    const known = await readCommits(range);
    for (const { id, status, headCommit, statusCommit, decidedAt } of related) {
      if (status !== "fixed" || (decidedAt !== null && decidedAt < createdAt)) continue;
      if (!onBranch(headCommit!) && !known.has(headCommit!) && place(headCommit!) === null)
        continue;
      const fixed = statusCommit === null ? null : place(statusCommit);
      if (fixed !== null && containsCommit(ancestry, commit, fixed)) continue;
      if (statusCommit !== null && (await isAncestor(cwd, statusCommit, mergeBase))) continue;
      return id;
    }
    return null;
  };

  let undoneFix: string | null = null;
  const standing: StandingReview[] = [];
  for (const { review, range, commit: match } of candidates) {
    let commit = match;
    if (commit !== range.to) {
      const undone = await findUndoneFix(review.createdAt, range, commit);
      undoneFix ??= undone;
      // Without the places, problems on other versions of the branch would go unnoticed.
      if (undone !== null || places.failure !== null) {
        if (!own.has(review)) continue;
        commit = range.to;
      }
    }
    const replaced = onBranch(range.to) ? new Map() : await readCommits(range);
    standing.push({ review, range, commit, replaced });
  }
  const locate = (commit: string) =>
    onBranch(commit)
      ? commit
      : (place(commit) ?? standing.find(({ replaced }) => replaced.has(commit))?.commit ?? null);

  const attempts = new Map<string, string>();
  for (const { id, input } of executions) {
    if (input.targetKind === "staged" || input.headCommit === null) continue;
    const { headCommit: to } = input;
    if (input.targetKind !== "base") {
      const commit = locate(to);
      if (commit !== null) attempts.set(id, commit);
      continue;
    }
    const range = rangeOf(input);
    if (range === null) continue;
    const commit = (await isOwn(range))
      ? to
      : (changes.find(range) ??
        standing.find(({ range: { from }, replaced }) => from === range.from && replaced.has(to))
          ?.commit);
    if (commit !== undefined) attempts.set(id, commit);
  }
  return {
    standing,
    own,
    attempts,
    locate,
    undoneFix,
    replayFailure: changes.failure ?? places.failure,
  };
}

/** Whether a finding was reported or decided since then, and can still matter to the branch. */
function isRecent(finding: ReadinessEvidence["findings"][number], since: string): boolean {
  const { headCommit, targetKind, severity, status, reportedAt, decidedAt } = finding;
  if (headCommit === null || targetKind === "staged") return false;
  if (severity === "info" || status === "dismissed") return false;
  return reportedAt >= since || (status === "fixed" && (decidedAt === null || decidedAt >= since));
}

function rangeOf(target: {
  targetKind: string;
  mergeBaseCommit: string | null;
  headCommit: string | null;
}): CommitRange | null {
  const { targetKind, mergeBaseCommit: from, headCommit: to } = target;
  return targetKind === "base" && from !== null && to !== null ? { from, to } : null;
}

/** The commits in the range with their parents, newest first. */
export async function listCommits(cwd: string, { from, to }: CommitRange): Promise<CommitGraph> {
  const { stdout } = await execa("git", ["rev-list", "--parents", `${from}..${to}`], { cwd });
  return new Map(
    stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [commit, ...parents] = line.split(" ");
        return [commit!, parents] as const;
      }),
  );
}

export function isFinishedReview(review: CoverageReview): boolean {
  return (
    review.inputVerified === 1 &&
    ((review.outcome === "completed" && review.skippedReason === null) ||
      (review.sourceExecutionId === null && review.skippedReason === ALL_FILES_EXCLUDED))
  );
}
