import { execa } from "execa";
import { z } from "zod";

const REQUEST_TIMEOUT_MS = 30_000;

const PullRequestSchema = z.object({
  number: z.number().int(),
  state: z.string(),
  url: z.url(),
  headRefOid: z.string(),
  baseRefName: z.string(),
  author: z.object({ login: z.string() }),
});
const PULL_REQUEST_FIELDS = "number,state,url,headRefOid,baseRefName,author";

const IssueCommentSchema = z.object({
  id: z.number().int(),
  body: z.string().nullable(),
  // GitHub returns no user for a deleted account.
  user: z.object({ id: z.number().int() }).nullable(),
});
const GitRefSchema = z.object({ object: z.object({ sha: z.string() }) });
const UserSchema = z.object({ id: z.number().int(), login: z.string() });
const RepositorySchema = z.object({ private: z.boolean() });
const WrittenCommentSchema = z.object({ html_url: z.string() });

export type PullRequest = z.output<typeof PullRequestSchema>;
export type IssueComment = z.output<typeof IssueCommentSchema>;
export type GitHubUser = z.output<typeof UserSchema>;

/** Runs GitHub requests through the user's own authenticated `gh`, from their checkout. */
export class GitHubClient {
  constructor(private readonly cwd: string) {}

  async getPullRequest(number: number): Promise<PullRequest> {
    const stdout = await this.run(["pr", "view", String(number), "--json", PULL_REQUEST_FIELDS]);
    return PullRequestSchema.parse(JSON.parse(stdout));
  }

  async listOpenPullRequests(headBranch: string): Promise<PullRequest[]> {
    const stdout = await this.run([
      "pr",
      "list",
      "--state",
      "open",
      "--head",
      headBranch,
      "--json",
      PULL_REQUEST_FIELDS,
    ]);
    return z.array(PullRequestSchema).parse(JSON.parse(stdout));
  }

  /**
   * The current tip of the pull request's base branch. The pull request's own `baseRefOid` can
   * lag behind it, because GitHub does not refresh that field each time the base moves.
   */
  async getBaseCommit(pullRequest: PullRequest): Promise<string> {
    const branch = pullRequest.baseRefName.split("/").map(encodeURIComponent).join("/");
    const ref = await this.api(pullRequest, `/git/ref/heads/${branch}`, GitRefSchema);
    return ref.object.sha;
  }

  async isPrivateRepository(pullRequest: PullRequest): Promise<boolean> {
    return (await this.api(pullRequest, "", RepositorySchema)).private;
  }

  async getAuthenticatedUser(pullRequest: PullRequest): Promise<GitHubUser> {
    const { host } = repositoryOf(pullRequest);
    return UserSchema.parse(JSON.parse(await this.run(["api", "--hostname", host, "user"])));
  }

  async listComments(pullRequest: PullRequest): Promise<IssueComment[]> {
    const { host, path } = repositoryOf(pullRequest);
    // One comment per line. `--slurp` would return valid JSON, but gh before 2.48 lacks it.
    const stdout = await this.run([
      "api",
      "--hostname",
      host,
      "--paginate",
      "--jq",
      ".[] | {id, body, user}",
      `${path}/issues/${pullRequest.number}/comments?per_page=100`,
    ]);
    return stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => IssueCommentSchema.parse(JSON.parse(line)));
  }

  async createComment(pullRequest: PullRequest, body: string): Promise<string> {
    return this.writeComment(pullRequest, "POST", `/issues/${pullRequest.number}/comments`, body);
  }

  async updateComment(pullRequest: PullRequest, id: number, body: string): Promise<string> {
    return this.writeComment(pullRequest, "PATCH", `/issues/comments/${id}`, body);
  }

  private async writeComment(
    pullRequest: PullRequest,
    method: "POST" | "PATCH",
    path: string,
    body: string,
  ): Promise<string> {
    const written = await this.api(pullRequest, path, WrittenCommentSchema, {
      flags: ["--method", method, "--input", "-"],
      input: JSON.stringify({ body }),
    });
    return written.html_url;
  }

  /** Requests a path under the repository that owns the pull request, which can differ from the checkout's own. */
  private async api<T>(
    pullRequest: PullRequest,
    path: string,
    schema: z.ZodType<T>,
    { flags = [], input }: { flags?: string[]; input?: string } = {},
  ): Promise<T> {
    const { host, path: repository } = repositoryOf(pullRequest);
    const args = ["api", "--hostname", host, ...flags, `${repository}${path}`];
    return schema.parse(JSON.parse(await this.run(args, input)));
  }

  private async run(args: string[], input?: string): Promise<string> {
    const result = await execa("gh", args, {
      cwd: this.cwd,
      reject: false,
      timeout: REQUEST_TIMEOUT_MS,
      env: { GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
      ...(input !== undefined && { input }),
    });
    if (!result.failed) return result.stdout;
    if (result.code === "ENOENT") {
      throw new Error(
        "`diffowl publish` needs the GitHub CLI. Install gh from https://cli.github.com, then run `gh auth login`.",
      );
    }
    if (result.timedOut) {
      throw new Error("GitHub did not respond in time. Check your connection, then publish again.");
    }
    const detail = result.stderr.trim() || (result.shortMessage ?? "unknown error");
    // gh reserves exit code 4 for a command that needs authentication.
    if (result.exitCode === 4 || detail.includes("(HTTP 401)")) {
      throw new Error(`GitHub CLI is not authenticated. Run \`gh auth login\`.\n${detail}`);
    }
    if (detail.includes("(HTTP 403)")) {
      throw new Error(
        `GitHub refused the request. Check your access to the repository.\n${detail}`,
      );
    }
    throw new Error(`GitHub CLI request failed: ${detail}`);
  }
}

export function repositoryOf(pullRequest: PullRequest) {
  const { host, pathname } = new URL(pullRequest.url);
  const [owner, name] = pathname.split("/").filter(Boolean);
  if (owner === undefined || name === undefined) {
    throw new Error(`GitHub returned an unexpected pull request URL: ${pullRequest.url}`);
  }
  return { host, slug: `${owner}/${name}`, path: `repos/${owner}/${name}` };
}
