import { execa } from "execa";
import { resolveCommitRef } from "../git/diff.js";
import { resolveSharedDiffOwlDir } from "../git/state-root.js";
import { withFindingDatabase } from "../state/findings-query.js";
import { listFindingsDecidedAt } from "../state/repositories/events.js";
import { GitHubClient, repositoryOf, type PullRequest } from "./client.js";
import { hasUnmarkedFindings, postedFindings, type FindingsSection } from "./comment.js";
import {
  exposesMergedBug,
  findComment,
  getCurrentBranch,
  hasCommit,
  readSnapshot,
  renderSnapshot,
  writeComment,
  type PublishSnapshot,
  type WrittenComment,
} from "./publish.js";

const FETCH_TIMEOUT_MS = 60_000;

export interface AutoUpdateOptions {
  projectRoot: string;
  /** The saved choice to describe findings, not only count them. */
  includeFindings: boolean;
}

export type AutoUpdateResult =
  | WrittenComment
  | { kind: "unchanged"; url: string }
  | { kind: "skipped"; reason: string }
  /** GitHub has no open pull request at this commit. One can appear shortly after a push. */
  | { kind: "no-pull-request"; reason: string };

/**
 * Brings the pull request comment up to date with nobody present: it never asks, and it does
 * nothing in every case where `publishBranchReview` would need a decision.
 */
export async function autoUpdateComment(options: AutoUpdateOptions): Promise<AutoUpdateResult> {
  const { projectRoot } = options;
  const branchName = await getCurrentBranch(projectRoot);
  if (branchName === "") return { kind: "skipped", reason: "HEAD is not on a branch" };
  const head = await resolveCommitRef("HEAD", projectRoot);
  const github = new GitHubClient(projectRoot);
  // A fork can have an open pull request from a branch with the same name.
  const [pullRequest, ...others] = (await github.listOpenPullRequests(branchName)).filter(
    (candidate) => candidate.headRefOid === head,
  );
  if (pullRequest === undefined) {
    return {
      kind: "no-pull-request",
      reason: `no open pull request for ${branchName} is at ${head.slice(0, 12)}`,
    };
  }
  if (others.length > 0) {
    return { kind: "skipped", reason: `several open pull requests have the branch ${branchName}` };
  }

  const user = await github.getAuthenticatedUser(pullRequest);
  const existing = await findComment(github, pullRequest, user.id);
  if (existing === undefined && pullRequest.author.login !== user.login) {
    return { kind: "skipped", reason: "someone else opened the pull request" };
  }

  const base = await github.getBaseCommit(pullRequest);
  if (!(await hasCommit(projectRoot, base))) await fetchCommit(projectRoot, pullRequest, base);
  const snapshot = await readSnapshot({ projectRoot, cwd: projectRoot }, pullRequest, base);
  if (snapshot.readiness.worktree_clean === false && (await hasDecisionAtHead(snapshot))) {
    // Otherwise the comment could call a finding fixed before the fix is on the pull request.
    return {
      kind: "skipped",
      reason: "a finding changed and the checkout has uncommitted changes",
    };
  }
  if (existing === undefined && snapshot.branch.review === null) {
    return { kind: "skipped", reason: "the branch has no finished review yet" };
  }

  const posted = existing?.body ?? "";
  const findings = await chooseFindings(github, options, snapshot, posted);
  if (findings.kind !== "current" && hasUnmarkedFindings(posted)) {
    return {
      kind: "skipped",
      reason: "an earlier version posted its findings list; run `diffowl publish` once",
    };
  }
  const body = await renderSnapshot(snapshot, findings);
  if (body === posted) return { kind: "unchanged", url: pullRequest.url };
  return writeComment(github, snapshot, user.id, existing, body);
}

/**
 * Whether a decision about one of the branch's findings was recorded at this commit. It can rest on
 * code that is still uncommitted. The database keeps the commit with the decision, so an update that
 * reads the decision sees this too.
 */
async function hasDecisionAtHead(snapshot: PublishSnapshot): Promise<boolean> {
  const stateDir = await resolveSharedDiffOwlDir(snapshot.projectRoot);
  const decided = await withFindingDatabase(stateDir, (db) =>
    listFindingsDecidedAt(db, snapshot.headCommit),
  );
  return snapshot.branch.findings.some(({ id }) => decided.has(id));
}

async function chooseFindings(
  github: GitHubClient,
  { includeFindings }: AutoUpdateOptions,
  snapshot: PublishSnapshot,
  posted: string,
): Promise<FindingsSection> {
  // The first comment only counts findings.
  if (posted === "") return { kind: "counts" };
  // Nobody is here to confirm the details of a bug in merged code.
  if (includeFindings && !(await exposesMergedBug(github, snapshot))) {
    return { kind: "current" };
  }
  const list = postedFindings(posted);
  return list === null ? { kind: "counts" } : { kind: "posted", list };
}

/** Gets the tip of the base branch without moving a branch or a remote-tracking branch. */
async function fetchCommit(cwd: string, pullRequest: PullRequest, commit: string): Promise<void> {
  const { host, slug } = repositoryOf(pullRequest);
  const { stdout } = await execa("git", ["remote", "-v"], { cwd });
  // The user's own remote has the transport that works for them.
  const remote = stdout
    .split("\n")
    .map((line) => /^(\S+)\t(.*) \(fetch\)$/.exec(line))
    .find((match) => {
      const url = match?.[2]?.replace(/\/?(?:\.git)?$/, "").toLowerCase();
      return url?.endsWith(`/${slug.toLowerCase()}`) || url?.endsWith(`:${slug.toLowerCase()}`);
    })?.[1];
  await execa(
    "git",
    [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-prune",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      remote ?? `https://${host}/${slug}.git`,
      commit,
    ],
    { cwd, stdin: "ignore", timeout: FETCH_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: "0" } },
  );
}
