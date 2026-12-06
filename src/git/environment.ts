import { join } from "node:path";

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

export interface ChildEnvironment {
  env: NodeJS.ProcessEnv;
  /** Without this, execa merges the parent environment back over the removals. */
  extendEnv: false;
}

/**
 * execa options that pass this process's environment to a child, minus Git bindings.
 *
 * `git commit` binds its hooks to the committing checkout: always to its index, and in a
 * linked worktree or under `--git-dir` to its Git directory too. A review outlives that
 * commit, so no child inherits the index binding. `keep` says what happens to the rest:
 *
 * - `repository`: the child goes on working for the repository this process was started in.
 * - `none`: the child serves other directories, and must find each repository from there.
 */
export function childEnvironment(
  keep: "repository" | "none",
  overrides: NodeJS.ProcessEnv = {},
): ChildEnvironment {
  const env = { ...process.env };
  for (const name of INDEX_BINDINGS) delete env[name];
  if (keep === "none") for (const name of REPOSITORY_BINDINGS) delete env[name];
  return { env: { ...env, ...overrides }, extendEnv: false };
}

/**
 * execa options for Git run in a review's `directory`.
 *
 * A disposable checkout is bound to its own Git entry. Neither an inherited binding nor a
 * repository in a parent directory can then answer for it, and a checkout that has lost its
 * entry fails instead of passing as another one.
 */
export function checkoutGit(
  directory: string,
  disposable: boolean,
  overrides: NodeJS.ProcessEnv = {},
): ChildEnvironment & { cwd: string } {
  const environment = disposable
    ? childEnvironment("none", {
        ...overrides,
        GIT_DIR: join(directory, ".git"),
        GIT_WORK_TREE: directory,
      })
    : childEnvironment("repository", overrides);
  return { cwd: directory, ...environment };
}
