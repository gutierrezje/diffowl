import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { execa } from "execa";
import { loadConfigFromRoot } from "../config.js";
import { acquireHookReviewLock, releaseHookReviewLock } from "../git/hooks.js";
import { isAncestor } from "../git/reachability.js";
import { resolveSharedDiffOwlDir } from "../git/state-root.js";
import {
  getBranchReadiness,
  type BranchEvidence,
  type ReadinessOptions,
  type ReadinessResult,
} from "../review/readiness.js";
import { listVerifiedFindingIds } from "../state/pre-existing.js";
import { GitHubClient, type IssueComment, type PullRequest } from "./client.js";
import { COMMENT_MARKER, listedFindings, renderComment, type FindingsSection } from "./comment.js";

const LOCK_TIMEOUT_MS = 60_000;
const LOCK_POLL_MS = 100;

export interface PublishOptions extends Omit<ReadinessOptions, "base"> {
  /** Defaults to the one open pull request for the current branch. */
  pullRequest?: number;
  includeFindings: boolean;
  dryRun: boolean;
}

export interface PublishIo {
  /** Whether a person is at a terminal and can answer `confirm`. */
  interactive: boolean;
  /** Asks a person to allow details of a bug in already merged code where anyone can read them. */
  confirm(comment: { body: string; url: string }): Promise<boolean>;
}

export type PublishResult =
  | { kind: "dry-run"; body: string; url: string }
  | { kind: "not-interactive" | "declined" }
  | WrittenComment;

export interface WrittenComment {
  kind: "created" | "updated";
  url: string;
}

/** One pull request and what DiffOwl knows about its branch, read at one head and one base. */
export interface PublishSnapshot {
  projectRoot: string;
  pullRequest: PullRequest;
  base: string;
  headCommit: string;
  readiness: ReadinessResult;
  branch: BranchEvidence;
}

export async function publishBranchReview(
  options: PublishOptions,
  io: PublishIo,
): Promise<PublishResult> {
  const { projectRoot, includeFindings } = options;
  const github = new GitHubClient(projectRoot);
  const pullRequest =
    options.pullRequest === undefined
      ? await findPullRequest(github, projectRoot)
      : await github.getPullRequest(options.pullRequest);
  if (pullRequest.state !== "OPEN") {
    throw new Error(`Pull request ${pullRequest.number} is ${pullRequest.state.toLowerCase()}.`);
  }
  const base = await github.getBaseCommit(pullRequest);
  if (!(await hasCommit(projectRoot, base))) {
    throw new Error(
      `This checkout does not have ${base.slice(0, 12)}, the tip of the pull request's base branch ${pullRequest.baseRefName}. Run \`git fetch\`, then publish again.`,
    );
  }

  const snapshot = await readSnapshot(options, pullRequest, base);
  const body = await renderSnapshot(snapshot, {
    kind: includeFindings ? "current" : "counts",
  });
  if (options.dryRun) return { kind: "dry-run", body, url: pullRequest.url };

  if (includeFindings && (await exposesMergedBug(github, snapshot))) {
    if (!io.interactive) return { kind: "not-interactive" };
    if (!(await io.confirm({ body, url: pullRequest.url }))) return { kind: "declined" };
  }

  const { id: userId } = await github.getAuthenticatedUser(pullRequest);
  const existing = await findComment(github, pullRequest, userId);
  return writeComment(github, snapshot, userId, existing, body);
}

export async function readSnapshot(
  options: Omit<ReadinessOptions, "base">,
  pullRequest: PullRequest,
  base: string,
): Promise<PublishSnapshot> {
  const { result: readiness, branch } = await getBranchReadiness({ ...options, base });
  if (branch === null || readiness.target === null) {
    throw new Error(`Readiness could not be determined: ${readiness.diagnostic}`);
  }
  // Compare the commit readiness resolved, so a HEAD that moved meanwhile cannot slip through.
  const headCommit = readiness.target.head_commit;
  if (headCommit !== pullRequest.headRefOid) {
    throw new Error(await describeHeadMismatch(options.projectRoot, headCommit, pullRequest));
  }
  return { projectRoot: options.projectRoot, pullRequest, base, headCommit, readiness, branch };
}

export async function renderSnapshot(
  { projectRoot, pullRequest, headCommit, readiness, branch }: PublishSnapshot,
  findings: FindingsSection,
): Promise<string> {
  const { publish } = await loadConfigFromRoot(projectRoot);
  return renderComment({
    headCommit,
    baseBranch: pullRequest.baseRefName,
    readiness,
    branch,
    findings,
    attribution: publish.attribution,
  });
}

/**
 * Whether listing the findings would tell the public about a bug that people may already be
 * running. Most findings are about code that is proposed in a public diff and not merged. One
 * verified as pre-existing is in the base branch, and that holds after the verification stops
 * applying to readiness.
 */
export async function exposesMergedBug(
  github: GitHubClient,
  { projectRoot, pullRequest, branch }: PublishSnapshot,
): Promise<boolean> {
  const verified = await listVerifiedFindingIds(await resolveSharedDiffOwlDir(projectRoot));
  return (
    listedFindings(branch.findings).some(
      (finding) => finding.disposition === "pre-existing" || verified.has(finding.id),
    ) && !(await github.isPrivateRepository(pullRequest))
  );
}

/** The comment that this user published on the pull request before. */
export async function findComment(
  github: GitHubClient,
  pullRequest: PullRequest,
  userId: number,
): Promise<IssueComment | undefined> {
  return (await github.listComments(pullRequest)).find(
    (comment) => comment.user?.id === userId && comment.body?.startsWith(COMMENT_MARKER),
  );
}

/** Writes one comment at a time per clone, so two publishers cannot both post the first one. */
export async function writeComment(
  github: GitHubClient,
  snapshot: PublishSnapshot,
  userId: number,
  existing: IssueComment | undefined,
  body: string,
): Promise<WrittenComment> {
  const { stdout: gitDir } = await execa(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd: snapshot.projectRoot },
  );
  const lockFile = join(gitDir, "diffowl", "publish.lock");
  await mkdir(dirname(lockFile), { recursive: true });
  const giveUpAt = Date.now() + LOCK_TIMEOUT_MS;
  while (!acquireHookReviewLock(lockFile)) {
    if (Date.now() >= giveUpAt) {
      throw new Error("Another DiffOwl process is still posting a comment. Publish again.");
    }
    await sleep(LOCK_POLL_MS);
  }
  try {
    return await writeUnchangedComment(github, snapshot, userId, existing, body);
  } finally {
    releaseHookReviewLock(lockFile);
  }
}

async function writeUnchangedComment(
  github: GitHubClient,
  { pullRequest, base, headCommit }: PublishSnapshot,
  userId: number,
  existing: IssueComment | undefined,
  body: string,
): Promise<WrittenComment> {
  // The verdict holds only for this head and base, and either can move while readiness runs or a
  // person decides.
  const current = await github.getPullRequest(pullRequest.number);
  if (
    current.state !== "OPEN" ||
    current.headRefOid !== headCommit ||
    current.baseRefName !== pullRequest.baseRefName ||
    (await github.getBaseCommit(current)) !== base
  ) {
    throw new Error("The pull request changed before the comment was posted. Publish again.");
  }
  // An automatic update and a manual publish can overlap, and the later one would undo the other.
  const latest = await findComment(github, pullRequest, userId);
  if (latest?.id !== existing?.id || latest?.body !== existing?.body) {
    throw new Error("The comment changed before this one was posted. Publish again.");
  }
  return existing === undefined
    ? { kind: "created", url: await github.createComment(pullRequest, body) }
    : { kind: "updated", url: await github.updateComment(pullRequest, existing.id, body) };
}

async function findPullRequest(github: GitHubClient, cwd: string): Promise<PullRequest> {
  const branch = await getCurrentBranch(cwd);
  if (branch === "") {
    throw new Error("HEAD is not on a branch. Name the pull request with --pr <number>.");
  }
  const [pullRequest, ...others] = await github.listOpenPullRequests(branch);
  if (pullRequest === undefined) {
    throw new Error(
      `No open pull request has the head branch ${branch}. Open one, or name it with --pr <number>.`,
    );
  }
  if (others.length > 0) {
    const numbers = [pullRequest, ...others].map((candidate) => candidate.number).join(", ");
    throw new Error(
      `Several open pull requests have the head branch ${branch}: ${numbers}. Name one with --pr <number>.`,
    );
  }
  return pullRequest;
}

/** The checked out branch, or an empty string on a detached HEAD. */
export async function getCurrentBranch(cwd: string): Promise<string> {
  // `symbolic-ref --short` would print `heads/<branch>` when a tag has the same name.
  return (await execa("git", ["branch", "--show-current"], { cwd })).stdout;
}

async function describeHeadMismatch(
  cwd: string,
  localHead: string,
  { number, headRefOid }: PullRequest,
): Promise<string> {
  const mismatch = `Local HEAD ${localHead.slice(0, 12)} is not the head of pull request ${number}, ${headRefOid.slice(0, 12)}.`;
  if (!(await hasCommit(cwd, headRefOid))) {
    return `${mismatch} This checkout does not have that commit. Pull the pull request's branch, then publish again.`;
  }
  if (await isAncestor(cwd, headRefOid, localHead)) {
    return `${mismatch} Push your local commits, then publish again.`;
  }
  if (await isAncestor(cwd, localHead, headRefOid)) {
    return `${mismatch} Pull the newer commits, then publish again.`;
  }
  return `${mismatch} The two have diverged. Check out the pull request's branch, or pull and push until both match, then publish again.`;
}

export async function hasCommit(cwd: string, commit: string): Promise<boolean> {
  const { exitCode } = await execa("git", ["cat-file", "-e", `${commit}^{commit}`], {
    cwd,
    reject: false,
  });
  return exitCode === 0;
}
