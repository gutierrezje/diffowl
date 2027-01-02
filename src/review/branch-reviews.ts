import { execa } from "execa";
import { containsCommit, findMergeBase, isAncestor } from "../git/reachability.js";
import type { CoverageReview, ReadinessEvidence } from "../state/readiness-evidence.js";
import { ALL_FILES_EXCLUDED } from "./coverage.js";
import {
  rangeKey,
  replayChanges,
  type BranchPart,
  type CommitRange,
  type ReplayResult,
} from "./replay.js";
import { matchVersion, memoize, type RewrittenHistory } from "./rewritten-history.js";

export type CommitGraph = Map<string, readonly string[]>;

/** A finished review of a whole branch, under the current policy, that this branch can rely on. */
export interface StandingReview {
  review: CoverageReview;
  range: CommitRange;
  /** The newest commit of this branch that makes exactly the change the review read. */
  commit: string;
  /** Whether the commit it read is no longer in the history. */
  replaced: boolean;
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
  /** The commit of this branch that makes a commit's whole change, or null when there is none. */
  locate(commit: string): string | null;
  /** The same for a review of the commit that did not finish, or null when it does not matter. */
  locateAttempt(commit: string): string | null;
  /** Why a review of exactly this branch's change does not count, if that kept one from standing. */
  withheld: string | null;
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
    queue,
    current,
  }: {
    policy: string;
    includes: (path: string) => boolean;
    /** Commits whose hook review is waiting or failed. */
    queue: { pending: string[]; failed: { commit: string; timestamp: string }[] };
    /** What the branch contains now. */
    current: RewrittenHistory;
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
  // These read the branch as it is, so they need nothing from its other versions. Only content
  // can place the rest, and that content can also belong to another branch.
  const exact = usable.filter(({ review, range }) => own.has(review) && range.from === mergeBase);
  const isReadExactly = (commit: string) =>
    exact.some(({ range }) => containsCommit(ancestry, commit, range.to));

  const unanswered = listUnanswered(reviews, executions);
  const unfinished = unanswered.flatMap(({ input }) => rangeOf(input) ?? []);
  const changes = await replayChanges(
    cwd,
    parts,
    isReadExactly(head) ? [] : [...usable.map(({ range }) => range), ...unfinished],
    includes,
  );

  const commitsByRange = new Map<string, Promise<CommitGraph>>();
  const readCommits = (range: CommitRange) => {
    const commits = commitsByRange.get(rangeKey(range)) ?? listCommits(cwd, range);
    commitsByRange.set(rangeKey(range), commits);
    return commits;
  };
  const carried: { review: CoverageReview; range: CommitRange; commits: string[] }[] = [];
  for (const { review, range } of usable) {
    // A review whose head is still in the history can at least stand there.
    const places = [changes.find(range), own.has(review) ? range.to : null];
    const commits = [...new Set(places)].filter(
      (commit): commit is string => commit !== null && !isReadExactly(commit),
    );
    const [commit] = commits;
    if (commit === undefined) continue;
    // Newest first. An older one adds nothing where a newer one reaches as far.
    if (carried.some((newer) => containsCommit(ancestry, commit, newer.commits[0]!))) continue;
    carried.push({ review, range, commits });
  }

  const starts = new Map(executions.map(({ id, createdAt }) => [id, createdAt]));
  /** When the review read the branch. It can have finished much later. */
  const startOf = ({ sourceExecutionId, createdAt }: CoverageReview) =>
    starts.get(sourceExecutionId ?? "") ?? createdAt;
  // A review can carry over several rewrites. What came up on the versions in between is still
  // about this branch, so place it by content too, like the review itself.
  const since = carried.map(({ review }) => startOf(review)).sort()[0];
  const read = new Set<string>();
  for (const { range } of carried)
    for (const commit of (await readCommits(range)).keys()) read.add(commit);
  const isRelated = (commit: string, time: string | null) =>
    time === null || time >= since! || read.has(commit);
  const problems = since === undefined ? [] : listProblems(reviews, unanswered, queue, policy);
  const reported =
    since === undefined
      ? []
      : latestReports(findings)
          .filter(({ severity, status }) => severity !== "info" && status !== "dismissed")
          .map((finding) => ({
            ...finding,
            isRelated: isRelated(finding.headCommit, finding.reportedAt),
          }));
  const fixed = reported.filter(
    ({ status, decidedAt }) => status === "fixed" && (decidedAt === null || decidedAt >= since!),
  );
  const elsewhere = [
    ...[...reported.filter((finding) => finding.isRelated), ...fixed].map(
      ({ headCommit }) => headCommit,
    ),
    ...problems.filter(({ to, time }) => isRelated(to, time)).map(({ to }) => to),
  ].filter((commit) => !onBranch(commit));
  // Decisions from older versions can name the commit in any form, or not at all.
  const fixes = fixed.flatMap(({ statusCommit }) =>
    isCommitId(statusCommit) ? [statusCommit] : [],
  );
  const wholeChanges = await readWholeChanges(cwd, base, [...elsewhere, ...fixes]);
  const places = await replayChanges(cwd, parts, [...wholeChanges.values()], includes);
  // A fix can be in a file that reviews skip.
  const placeFixes = (parts: BranchPart[]) =>
    replayChanges(
      cwd,
      parts,
      fixes.flatMap((commit) => wholeChanges.get(commit) ?? []),
      () => true,
    );
  const fixPlaces = await placeFixes(parts);
  const placeIn = ({ find }: ReplayResult, commit: string) => {
    const range = wholeChanges.get(commit);
    return range === undefined ? null : find(range);
  };
  const locate = (commit: string) => (onBranch(commit) ? commit : placeIn(places, commit));
  let placeFailure = places.failure ?? fixPlaces.failure;

  const isInMergeBase = memoize((commit: string) =>
    // A fix commit that Git has deleted counts as missing.
    isAncestor(cwd, commit, mergeBase).catch(() => false),
  );
  /** Whether the base still has what one of its commits changed, in every file. */
  const isKeptByBase = memoize((commit: string) =>
    matchVersion(cwd, { from: `${commit}^`, to: mergeBase })
      .keepsWholeChange(`${commit}^`, commit, () => true)
      .catch(() => false),
  );
  const listOpen = async () => {
    const open = reported.filter(({ status }) => status !== "fixed");
    // Readiness blocks on these, so the review can stand.
    const shown = new Set(
      open.filter(({ headCommit }) => locate(headCommit) !== null).map(({ id }) => id),
    );
    const rest = open.filter(({ id }) => !shown.has(id));
    for (const { id } of await current.selectFindings(rest)) shown.add(id);
    return rest.filter(({ id }) => !shown.has(id));
  };
  let open: ReturnType<typeof listOpen> | undefined;

  /**
   * Why a review must not stand at a commit that makes exactly the change it read. The change can
   * have an unanswered problem that only another version of the branch shows. A branch that went
   * back to that change has also undone later fixes, and the state still says fixed. A new review
   * can tell, so the old one must not count.
   */
  const findProblem = async (
    review: CoverageReview,
    range: CommitRange,
    commit: string,
  ): Promise<string | null> => {
    const start = startOf(review);
    const known = await readCommits(range);
    const version = matchVersion(cwd, range);
    // A squash leaves no commit that makes only part of the change. The version that the review
    // read still has one.
    const readParts = await splitAtBaseMerges(cwd, {
      base: range.from,
      mergeBase: range.from,
      ancestry: known,
      chain: firstParents(known, range.to),
    });
    const unplaced = [...wholeChanges.values(), ...unfinished].filter(
      (change) => places.find(change) === null && changes.find(change) === null,
    );
    const versionPlaces = await replayChanges(cwd, readParts, unplaced, includes);
    placeFailure ??= versionPlaces.failure;
    if (placeFailure !== null) return `DiffOwl could not compare it with later work`;
    const hasRead = (reviewed: string) =>
      known.has(reviewed) || placeIn(versionPlaces, reviewed) !== null;

    let versionFixes: ReturnType<typeof placeFixes> | undefined;
    for (const finding of fixed) {
      const { id, headCommit, statusCommit, decidedAt } = finding;
      if (decidedAt !== null && decidedAt < start) continue;
      // The branch can have the defect without the commit that a later review reported it on.
      if (
        locate(headCommit) === null &&
        !hasRead(headCommit) &&
        !(await version.addsQuote(finding))
      )
        continue;
      /** The commit of this branch at which to look for the fix. */
      let fix: string | null = null;
      let isInBase = false;
      if (isCommitId(statusCommit)) {
        const place =
          placeIn(fixPlaces, statusCommit) ?? (onBranch(statusCommit) ? statusCommit : null);
        if (place !== null && containsCommit(ancestry, commit, place)) fix = place;
        else if (
          // The review can have read the fix before anyone recorded it.
          known.has(statusCommit) ||
          placeIn(await (versionFixes ??= placeFixes(readParts)), statusCommit) !== null
        )
          fix = commit;
        else if (await isInMergeBase(statusCommit)) {
          fix = commit;
          isInBase = true;
        }
      }
      // The base can bring a fix and take it back, which changes nothing in the branch's commits.
      const isTakenBack = async (place: string) => {
        if (place === statusCommit) return false;
        const removesQuote =
          (await version.hasQuote(range.to, finding)) &&
          !(await version.hasQuote(statusCommit!, finding));
        if (removesQuote) return version.hasQuote(place, finding);
        return isInBase && !(await isKeptByBase(statusCommit!));
      };
      if (fix === null || (await isTakenBack(fix)))
        return `DiffOwl cannot find the recorded fix for ${id} on the branch`;
    }

    open ??= listOpen();
    const lost = await open;
    const [finding] = [
      ...lost.filter(({ headCommit }) => hasRead(headCommit)),
      ...(await version.selectFindings(lost)),
    ];
    if (finding !== undefined)
      return `DiffOwl cannot tell whether ${finding.id}, from an earlier version of the branch, still applies`;

    for (const { kind, from, to, whole, time } of problems) {
      if (kind === "attempt" && time !== null && time < review.createdAt) continue;
      if (whole === null) {
        if (locate(to) !== null) continue;
        if (kind === "concern" && (await current.keepsWholeChange(from, to, includes))) continue;
        if (!hasRead(to) && !(await version.keepsWholeChange(from, to, includes))) continue;
      } else {
        if (changes.find(whole) !== null || (await isOwn(whole))) continue;
        const isPart = whole.from === range.from && known.has(to);
        if (
          !isPart &&
          versionPlaces.find(whole) === null &&
          !(await version.keepsWholeChange(from, to, includes))
        )
          continue;
      }
      const earlier = `a review of ${to.slice(0, 12)}, from an earlier version of the branch,`;
      return kind === "attempt"
        ? `${earlier} did not finish`
        : `${earlier} reported a concern without an ID`;
    }
    return null;
  };

  let withheld: string | null = null;
  const standing: StandingReview[] = [];
  for (const { review, range } of usable) {
    const commits = carried.find((item) => item.review === review)?.commits ?? [];
    for (const commit of commits) {
      const problem = await findProblem(review, range, commit);
      if (problem === null) {
        standing.push({ review, range, commit, replaced: !onBranch(range.to) });
        break;
      }
      withheld ??= problem;
    }
    if (exact.some((item) => item.review === review))
      standing.push({ review, range, commit: range.to, replaced: false });
  }

  // An exact review answers for the part of the branch that it read, whatever happened elsewhere.
  const unlessReadExactly = (to: string, commit: string | null) =>
    commit !== null && (onBranch(to) || !isReadExactly(commit)) ? commit : null;
  const locateAttempt = (commit: string) => unlessReadExactly(commit, locate(commit));
  const attempts = new Map<string, string>();
  for (const { id, input } of executions) {
    if (input.targetKind === "staged" || input.headCommit === null) continue;
    const { headCommit: to } = input;
    if (input.targetKind !== "base") {
      const commit = locateAttempt(to);
      if (commit !== null) attempts.set(id, commit);
      continue;
    }
    const range = rangeOf(input);
    if (range === null) continue;
    // Without a carried-over review, the same change on another branch says nothing about this one.
    const commit = (await isOwn(range))
      ? to
      : carried.length > 0
        ? unlessReadExactly(to, changes.find(range))
        : null;
    if (commit !== null) attempts.set(id, commit);
  }
  return {
    standing,
    own,
    attempts,
    locate,
    locateAttempt,
    withheld,
    replayFailure: changes.failure ?? placeFailure,
  };
}

type CommittedFinding = ReadinessEvidence["findings"][number] & { headCommit: string };

/** Newest first, one report per finding and commit. A later review of a commit replaces earlier ones. */
export function latestReports(findings: ReadinessEvidence["findings"]): CommittedFinding[] {
  const reports = new Set<string>();
  return findings.flatMap(({ headCommit, ...finding }) => {
    const report = `${finding.id} ${headCommit}`;
    if (finding.targetKind === "staged" || headCommit === null || reports.has(report)) return [];
    reports.add(report);
    return [{ ...finding, headCommit }];
  });
}

/** What no finding shows: a review that did not finish, or a concern that quoted no code. */
interface Problem {
  kind: "attempt" | "concern";
  /** Where the diff starts, if known. */
  from: string | null;
  to: string;
  /** For an attempt at a whole branch, which no part of the range can stand for. */
  whole: CommitRange | null;
  /** Null for a review that has yet to finish. */
  time: string | null;
}

/** Attempts that did not finish, or whose result DiffOwl did not fully store. */
function listUnanswered(
  reviews: CoverageReview[],
  executions: ReadinessEvidence["executions"],
): ReadinessEvidence["executions"] {
  const published = new Set(
    reviews.filter((review) => review.published === 1).map((review) => review.sourceExecutionId),
  );
  return executions.filter(({ id, outcome }) => outcome !== "completed" || !published.has(id));
}

function listProblems(
  reviews: CoverageReview[],
  unanswered: ReadinessEvidence["executions"],
  queue: { pending: string[]; failed: { commit: string; timestamp: string }[] },
  policy: string,
): Problem[] {
  const concerns = reviews.flatMap((review): Problem[] => {
    const { targetKind, baseCommit, mergeBaseCommit, headCommit: to, createdAt: time } = review;
    if (targetKind === "staged" || to === null || !review.untrackedActionableCount) return [];
    return [{ kind: "concern", from: mergeBaseCommit ?? baseCommit, to, whole: null, time }];
  });
  const attempts = unanswered.flatMap(({ input, outcome, createdAt }): Problem[] => {
    const { targetKind, baseCommit: from, headCommit: to } = input;
    if (targetKind === "staged" || to === null) return [];
    const whole = rangeOf(input);
    // No earlier or later review says what a running one will report.
    const time = outcome === "running" ? null : createdAt;
    if (whole === null && time !== null && isRetried(reviews, policy, to, time)) return [];
    return [{ kind: "attempt", from, to, whole, time }];
  });
  const hooks = [
    ...queue.pending.map((commit) => ({ commit, timestamp: null })),
    ...queue.failed.filter(
      ({ commit, timestamp }) => !isRetried(reviews, policy, commit, timestamp),
    ),
  ].map(
    ({ commit: to, timestamp: time }): Problem => ({
      kind: "attempt",
      from: null,
      to,
      whole: null,
      time,
    }),
  );
  return [...concerns, ...attempts, ...hooks];
}

/** Whether a finished review of the same single commit came after a failed one. */
export function isRetried(
  reviews: CoverageReview[],
  policy: string,
  commit: string,
  time: string,
): boolean {
  return reviews.some(
    (review) =>
      (review.targetKind === "commit" || review.targetKind === "last-commit") &&
      review.headCommit === commit &&
      review.createdAt >= time &&
      review.policySha256 === policy &&
      isFinishedReview(review),
  );
}

/** The change that each commit makes since it left the base, without the commits Git has deleted. */
async function readWholeChanges(
  cwd: string,
  base: string,
  commits: string[],
): Promise<Map<string, CommitRange>> {
  const changes = new Map<string, CommitRange>();
  if (commits.length === 0) return changes;
  // The state holds commits of every branch, so asking Git about each one would be slow.
  const { stdout } = await execa("git", ["rev-list", "--parents", "--ignore-missing", "--stdin"], {
    cwd,
    input: [...new Set(commits), `^${base}`].map((commit) => `${commit}\n`).join(""),
  });
  const graph = parseCommits(stdout);
  const mergeBases = new Map<string, Promise<string | null>>();
  for (const to of new Set(commits)) {
    if (!graph.has(to)) continue;
    const inBase = new Set<string>();
    const visited = new Set<string>();
    for (const pending = [to]; pending.length > 0; ) {
      const commit = pending.pop()!;
      if (visited.has(commit)) continue;
      visited.add(commit);
      const parents = graph.get(commit);
      if (parents === undefined) inBase.add(commit);
      else pending.push(...parents);
    }
    // Commits that left the base in the same places have the same merge base.
    const key = [...inBase].sort().join(" ");
    const found =
      mergeBases.get(key) ??
      (inBase.size > 1 ? findMergeBase(cwd, base, to) : Promise.resolve([...inBase][0] ?? null));
    mergeBases.set(key, found);
    const from = await found;
    if (from !== null) changes.set(to, { from, to });
  }
  return changes;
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
  return parseCommits(stdout);
}

function parseCommits(lines: string): CommitGraph {
  return new Map(
    lines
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
