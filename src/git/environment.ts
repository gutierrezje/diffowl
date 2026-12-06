/**
 * Which of a commit's Git bindings a child process keeps.
 *
 * `git commit` binds its hooks to the committing checkout: always to its index, and in a
 * linked worktree or under `--git-dir` to its Git directory too. A review outlives that
 * commit and runs Git for a second, disposable checkout, so each child says what it needs.
 *
 * - `repository`: a child that goes on working for the committing repository. The index
 *   binding goes; it is the commit's, and `git worktree add` writes a new checkout's index
 *   through it, over the author's.
 * - `none`: a child that must find its repository from its working directory. Git in the
 *   disposable checkout would otherwise answer for the author's checkout.
 * - `all`: a child that reads the checkout this process was started for.
 */
export type CommitBindings = "all" | "repository" | "none";

export interface ChildEnvironment {
  env: NodeJS.ProcessEnv;
  /** Without this, execa merges the parent environment back over the removals. */
  extendEnv: false;
}

/** execa options that pass this process's environment on with only the bindings in `keep`. */
export function childEnvironment(
  keep: CommitBindings,
  overrides: NodeJS.ProcessEnv = {},
): ChildEnvironment {
  const env = { ...process.env, ...overrides };
  if (keep !== "all") {
    delete env["GIT_INDEX_FILE"];
    delete env["GIT_PREFIX"];
  }
  if (keep === "none") {
    delete env["GIT_DIR"];
    delete env["GIT_WORK_TREE"];
  }
  return { env, extendEnv: false };
}
