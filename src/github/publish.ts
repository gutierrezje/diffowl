import { execa } from "execa";
import { loadConfigFromRoot } from "../config.js";
import { isAncestor } from "../git/reachability.js";
import { resolveSharedDiffOwlDir } from "../git/state-root.js";
import { getBranchReadiness, type ReadinessOptions } from "../review/readiness.js";
import { listVerifiedFindingIds } from "../state/pre-existing.js";
import { GitHubClient, type PullRequest } from "./client.js";
import { COMMENT_MARKER, renderComment } from "./comment.js";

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
  | { kind: "created" | "updated"; url: string };

export async function publishBranchReview(
  options: PublishOptions,
  io: PublishIo,
): Promise<PublishResult> {
  const { projectRoot, includeFindings } = options;
  // Config discovery walks past the worktree's own root. In a worktree nested inside another
  // checkout, it can find that checkout and so publish another branch's review.
  const [worktree, projectWorktree] = await Promise.all([
    worktreeRoot(options.cwd ?? projectRoot),
    worktreeRoot(projectRoot),
  ]);
  if (worktree !== projectWorktree) {
    throw new Error(
      `This worktree has no .diffowl.yml, and the nearest one belongs to another checkout, ${projectWorktree}. Run \`diffowl init\` here, or publish from that checkout.`,
    );
  }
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

  const { result, branch } = await getBranchReadiness({ ...options, base });
  if (branch === null || result.target === null) {
    throw new Error(`Readiness could not be determined: ${result.diagnostic}`);
  }
  // Compare the commit readiness resolved, so a HEAD that moved meanwhile cannot slip through.
  const headCommit = result.target.head_commit;
  if (headCommit !== pullRequest.headRefOid) {
    throw new Error(await describeHeadMismatch(projectRoot, headCommit, pullRequest));
  }

  const { publish } = await loadConfigFromRoot(projectRoot);
  const body = renderComment({
    headCommit,
    readiness: result,
    branch,
    includeFindings,
    attribution: publish.attribution,
  });
  if (options.dryRun) return { kind: "dry-run", body, url: pullRequest.url };

  // Most findings are about code that is proposed in a public diff and not merged. One verified as
  // pre-existing describes a bug in the base branch, which people may already be running. That
  // holds after the finding is fixed here and after the verification stops applying to readiness.
  if (includeFindings) {
    const verified = await listVerifiedFindingIds(await resolveSharedDiffOwlDir(projectRoot));
    const exposesMergedBug = branch.findings.some(
      (finding) => finding.disposition === "pre-existing" || verified.has(finding.id),
    );
    if (exposesMergedBug && !(await github.isPrivateRepository(pullRequest))) {
      if (!io.interactive) return { kind: "not-interactive" };
      if (!(await io.confirm({ body, url: pullRequest.url }))) return { kind: "declined" };
    }
  }

  const userId = await github.getAuthenticatedUserId(pullRequest);
  const existing = (await github.listComments(pullRequest)).find(
    (comment) => comment.user?.id === userId && comment.body?.startsWith(COMMENT_MARKER),
  );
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
  return existing === undefined
    ? { kind: "created", url: await github.createComment(pullRequest, body) }
    : { kind: "updated", url: await github.updateComment(pullRequest, existing.id, body) };
}

async function worktreeRoot(cwd: string): Promise<string> {
  return (await execa("git", ["rev-parse", "--show-toplevel"], { cwd })).stdout;
}

async function findPullRequest(github: GitHubClient, cwd: string): Promise<PullRequest> {
  // `symbolic-ref --short` would print `heads/<branch>` when a tag has the same name.
  const { stdout: branch } = await execa("git", ["branch", "--show-current"], { cwd });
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

async function hasCommit(cwd: string, commit: string): Promise<boolean> {
  const { exitCode } = await execa("git", ["cat-file", "-e", `${commit}^{commit}`], {
    cwd,
    reject: false,
  });
  return exitCode === 0;
}
