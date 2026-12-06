import { existsSync } from "node:fs";
import { join } from "node:path";

export interface CheckoutProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Without this, execa merges the parent environment back over the removals. */
  extendEnv: false;
}

/**
 * execa options for a child that works on the checkout in `directory`.
 *
 * `git commit` binds its hooks to the committing checkout: always to its index, and in a
 * linked worktree or under `--git-dir` to its Git directory too. A review outlives that
 * commit and runs Git for a second checkout, so it must not inherit either binding blindly.
 *
 * - The index binding always goes. `git worktree add` writes the new checkout's index
 *   through it, over the author's, and nothing here reads a commit's temporary index.
 * - The repository binding goes when `directory` has its own `.git` entry: Git then finds
 *   the checkout from the directory, and the binding could only name a different one. A
 *   work tree without that entry is reachable through the binding alone, so there it stays.
 */
export function checkoutProcess(
  directory: string,
  overrides: NodeJS.ProcessEnv = {},
): CheckoutProcessOptions {
  const env = { ...process.env, ...overrides };
  delete env["GIT_INDEX_FILE"];
  delete env["GIT_PREFIX"];
  if (existsSync(join(directory, ".git"))) {
    delete env["GIT_DIR"];
    delete env["GIT_WORK_TREE"];
  }
  return { cwd: directory, env, extendEnv: false };
}
