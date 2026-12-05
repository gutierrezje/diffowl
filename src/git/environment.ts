const COMMIT_BINDINGS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"];

export interface GitFromDirectoryOptions {
  env: NodeJS.ProcessEnv;
  /** Without this, execa merges the parent environment back over the removals. */
  extendEnv: false;
}

/**
 * execa options for a child that must find its Git checkout from its working directory.
 *
 * `git commit` binds its hooks to the committing checkout: always to its index, and in a
 * linked worktree to its Git directory too. Git run for another checkout must not inherit
 * them: the index is overwritten or makes Git fail, and the Git directory makes Git answer
 * for the committing checkout.
 */
export function withoutCommitBindings(overrides: NodeJS.ProcessEnv = {}): GitFromDirectoryOptions {
  const env = { ...process.env, ...overrides };
  for (const name of COMMIT_BINDINGS) delete env[name];
  return { env, extendEnv: false };
}
