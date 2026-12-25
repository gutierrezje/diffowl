import { execa } from "execa";
import { containsCommit, isAncestor } from "../git/reachability.js";
import type { CoverageReview, ReadinessEvidence } from "../state/readiness-evidence.js";
import { ALL_FILES_EXCLUDED } from "./coverage.js";
import { rangeKey, replayChanges, type BranchPart, type CommitRange } from "./replay.js";
import { matchRewrittenHistory, matchVersion } from "./rewritten-history.js";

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
  /** The commit of this branch that includes what a commit changed, or null for other work. */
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
  const parts = await splitAtBaseMerges(cwd, branch);
  // A commit's change starts at its own merge base, which a merge of the base moves.
  const mergeBases = new Map(
    parts.flatMap(({ onto, commits }) =>
      commits.map((commit) => [commit, Promise.resolve<string | null>(onto)] as const),
    ),
  );
  const readMergeBase = (commit: string) => {
    const found = mergeBases.get(commit) ?? findMergeBase(cwd, base, commit);
    mergeBases.set(commit, found);
    return found;
  };
  /** Whether the range starts where this branch does, as seen from one of its commits. */
  const isOwn = async ({ from, to }: CommitRange) =>
    onBranch(to) && (await readMergeBase(to)) === from;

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
  const changes = await replayChanges(
    cwd,
    parts,
    [...usable.map(({ range }) => range), ...unfinished],
    includes,
  );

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
  // A review can carry over several rewrites. What came up on the versions between them is still
  // about this branch, so place it by content too, like the review itself.
  const since = carried.map(({ review }) => review.createdAt).sort()[0];
  const recent = since === undefined ? [] : findings.filter((finding) => isRecent(finding, since));
  const elsewhere =
    since === undefined
      ? []
      : [
          ...recent.map(({ headCommit }) => headCommit),
          // Concerns that quoted no code have no finding.
          ...reviews
            .filter(
              ({ targetKind, untrackedActionableCount, createdAt }) =>
                targetKind !== "staged" &&
                (untrackedActionableCount ?? 0) > 0 &&
                createdAt >= since,
            )
            .map(({ headCommit }) => headCommit),
          ...executions
            .filter(({ outcome, createdAt }) => outcome !== "completed" && createdAt >= since)
            .map(({ input }) => input.headCommit),
          ...queued,
        ].filter((commit) => commit !== null && !onBranch(commit));
  const fixes = recent.flatMap(({ status, statusCommit }) =>
    // Decisions from older versions can name the commit in any form, or not at all.
    status === "fixed" && isCommitId(statusCommit) ? [statusCommit] : [],
  );
  const wholeChanges = new Map<string, CommitRange>();
  await Promise.all(
    [...new Set([...elsewhere, ...fixes])].map(async (to) => {
      const from = to === null ? null : await readMergeBase(to);
      if (to !== null && from !== null) wholeChanges.set(to, { from, to });
    }),
  );
  const places = await replayChanges(cwd, parts, [...wholeChanges.values()], includes);
  const place = (commit: string) => {
    const range = wholeChanges.get(commit);
    return range === undefined ? null : places.find(range);
  };

  // A squash leaves no commit that makes only part of the change. The version that a review read
  // still has one, so what came up on that part belongs to the review.
  const versions = new Map(carried.map(({ range }) => [rangeKey(range), range]));
  const versionPlaces = new Map(
    await Promise.all(
      [...versions].map(async ([key, range]) => {
        const commits = await readCommits(range);
        const version = await splitAtBaseMerges(cwd, {
          base: range.from,
          mergeBase: range.from,
          ancestry: commits,
          chain: firstParents(commits, range.to),
        });
        const rest = [...wholeChanges.values(), ...unfinished].filter(
          (change) => places.find(change) === null && changes.find(change) === null,
        );
        return [key, await replayChanges(cwd, version, rest, includes)] as const;
      }),
    ),
  );
  /** Whether a review read the whole change in the range, in whichever version of the branch. */
  const hasRead = (review: CommitRange, range: CommitRange | undefined) =>
    range !== undefined && (versionPlaces.get(rangeKey(review))?.find(range) ?? null) !== null;
  const placeFailure =
    places.failure ?? [...versionPlaces.values()].find(({ failure }) => failure)?.failure ?? null;

  const current = matchRewrittenHistory(cwd, {
    base_commit: base,
    merge_base_commit: mergeBase,
    head_commit: head,
  });
  /**
   * A branch that went back to what a review read has also undone later fixes, and the state still
   * says fixed. A new review can tell, so the old one must not stand there.
   */
  const findUndoneFix = async (createdAt: string, range: CommitRange, commit: string) => {
    const known = await readCommits(range);
    const unplaced: Parameters<typeof current.selectFindings>[0] = [];
    for (const { headCommit, ...finding } of recent) {
      const { id, status, statusCommit, decidedAt } = finding;
      if (headCommit === null || status !== "fixed") continue;
      if (decidedAt !== null && decidedAt < createdAt) continue;
      if (isCommitId(statusCommit)) {
        const fixed = place(statusCommit) ?? (onBranch(statusCommit) ? statusCommit : null);
        if (fixed !== null && containsCommit(ancestry, commit, fixed)) continue;
        // A fix commit that Git has deleted counts as missing.
        if (await isAncestor(cwd, statusCommit, mergeBase).catch(() => false)) continue;
      }
      if (
        onBranch(headCommit) ||
        known.has(headCommit) ||
        place(headCommit) !== null ||
        hasRead(range, wholeChanges.get(headCommit))
      )
        return id;
      unplaced.push({ ...finding, headCommit });
    }
    // The branch can have the defect without the commit that a later review reported it on.
    for (const version of [current, matchVersion(cwd, range)]) {
      const [finding] = await version.selectFindings(unplaced);
      if (finding !== undefined) return finding.id;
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
      if (undone !== null || placeFailure !== null) {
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
      : (place(commit) ??
        standing.find(
          ({ range, replaced }) => replaced.has(commit) || hasRead(range, wholeChanges.get(commit)),
        )?.commit ??
        null);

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
        standing.find(
          ({ range: read, replaced }) =>
            (read.from === range.from && replaced.has(to)) || hasRead(read, range),
        )?.commit);
    if (commit !== undefined) attempts.set(id, commit);
  }
  return {
    standing,
    own,
    attempts,
    locate,
    undoneFix,
    replayFailure: changes.failure ?? placeFailure,
  };
}

async function findMergeBase(cwd: string, base: string, commit: string): Promise<string | null> {
  const result = await execa("git", ["merge-base", base, commit], { cwd, reject: false });
  // Git also fails when it has deleted the commit.
  return result.exitCode === 0 ? result.stdout : null;
}

function firstParents(commits: CommitGraph, head: string): string[] {
  const chain: string[] = [];
  for (let cursor: string | undefined = head; cursor !== undefined && commits.has(cursor); ) {
    chain.push(cursor);
    cursor = commits.get(cursor)?.[0];
  }
  return chain;
}

/** Splits the first-parent chain where the merge base changes, newest first. */
async function splitAtBaseMerges(
  cwd: string,
  { base, mergeBase, ancestry, chain }: Omit<Branch, "head">,
): Promise<BranchPart[]> {
  const parts: BranchPart[] = [];
  let onto = mergeBase;
  for (const [index, commit] of chain.entries()) {
    // Only a merge can change it.
    if (index > 0 && ancestry.get(chain[index - 1]!)!.length > 1) {
      // Without a common ancestor, only the newer merge base can say what the commit changes.
      onto = (await findMergeBase(cwd, base, commit)) ?? onto;
    }
    const part = parts.at(-1);
    if (part?.onto === onto) part.commits.push(commit);
    else parts.push({ onto, commits: [commit] });
  }
  return parts;
}

function isCommitId(text: string | null): text is string {
  return text !== null && /^[0-9a-f]{40,64}$/.test(text);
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
