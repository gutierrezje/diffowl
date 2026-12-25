import { join, resolve } from "node:path";

// The index a commit hands its hooks. It belongs to that commit: `git worktree add` writes a
// new checkout's index through it, over the author's, and no reviewer process can see it.
const INDEX_BINDINGS = ["GIT_INDEX_FILE", "GIT_PREFIX"];
// Where Git finds a repository when it is told instead of discovering it.
const REPOSITORY_BINDINGS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
];

export function activeGitBindings(): string[] {
  return [...REPOSITORY_BINDINGS, ...INDEX_BINDINGS].filter(
    (name) => process.env[name] !== undefined,
  );
}

export interface ChildEnvironment {
  env: NodeJS.ProcessEnv;
  /** Without this, execa merges the parent environment back over the removals. */
  extendEnv: false;
}

/**
 * execa options that pass this process's environment to a child with the Git bindings in `keep`.
 *
 * `git commit` binds its hooks to the committing checkout: always to its index, and in a
 * linked worktree or under `--git-dir` to its Git directory too. A review outlives that
 * commit and runs Git for a second, disposable checkout, so each child says what it needs:
 *
 * - `all`: the child reads the caller's checkout as the caller's own Git would.
 * - `repository`: the child goes on working for this repository after the commit is over,
 *   or looks at the index a reviewer process can reach. The index binding goes.
 * - `none`: the child serves other directories and finds each repository from there.
 */
export function childEnvironment(
  keep: "all" | "repository" | "none",
  overrides: NodeJS.ProcessEnv = {},
): ChildEnvironment {
  const env = { ...process.env };
  if (keep !== "all") for (const name of INDEX_BINDINGS) delete env[name];
  if (keep === "none") for (const name of REPOSITORY_BINDINGS) delete env[name];
  return { env: { ...env, ...overrides }, extendEnv: false };
}

/**
 * execa options for Git run in a review's disposable checkout.
 *
 * The checkout belongs to this repository, so it keeps the repository's other bindings, but
 * Git is bound to the checkout's own Git entry. Neither an inherited binding nor a repository
 * in a parent directory can then answer for it, and a checkout that has lost its entry fails
 * instead of passing as another one.
 */
export function disposableCheckoutGit(
  directory: string,
  overrides: NodeJS.ProcessEnv = {},
): ChildEnvironment & { cwd: string } {
  // Git resolves a relative binding from the child's working directory, which is `directory`.
  const cwd = resolve(directory);
  const bound = { ...overrides, GIT_DIR: join(cwd, ".git"), GIT_WORK_TREE: cwd };
  return { cwd, ...childEnvironment("repository", bound) };
}
