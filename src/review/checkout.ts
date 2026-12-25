import { lstat, mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { type ChildEnvironment, childEnvironment } from "../git/environment.js";
import { ReviewCancelledError } from "./errors.js";

export interface ReviewCheckout {
  /** Where the reviewer's file tools run. */
  directory: string;
  /** True when `directory` exists only for this review and `dispose` removes it. */
  disposable: boolean;
  dispose(): Promise<void>;
}

export interface ReviewCheckoutOptions {
  signal?: AbortSignal | undefined;
  onWarning?: ((message: string) => void) | undefined;
}

type WorktreeAddOptions = ChildEnvironment & { cwd: string; cancelSignal?: AbortSignal };

/**
 * Gives the reviewer a directory whose files match the reviewed commit.
 *
 * A commit-anchored review gets a disposable detached worktree, so edits and
 * commits the author makes in `projectRoot` meanwhile cannot change what the
 * reviewer reads or trip the repository mutation guard. It holds tracked files
 * only: ignored files and submodule contents are absent. A staged review has no
 * commit to pin and stays in `projectRoot`, as does a review whose pinned
 * checkout cannot be created.
 */
export async function openReviewCheckout(
  projectRoot: string,
  commit: string | null,
  options: ReviewCheckoutOptions = {},
): Promise<ReviewCheckout> {
  const live: ReviewCheckout = {
    directory: projectRoot,
    disposable: false,
    dispose: async () => {},
  };
  if (commit === null) return live;

  let parent: string | undefined;
  try {
    parent = await mkdtemp(join(tmpdir(), "diffowl-review-checkout-"));
    const owned = parent;
    const gitOptions: WorktreeAddOptions = { cwd: projectRoot, ...childEnvironment("repository") };
    if (options.signal) gitOptions.cancelSignal = options.signal;
    await execa(
      "git",
      [
        "-c",
        // An absent hooks directory keeps the project's post-checkout hook from running.
        `core.hooksPath=${join(owned, "hooks")}`,
        "worktree",
        "add",
        "--detach",
        "--quiet",
        join(owned, "tree"),
        commit,
      ],
      gitOptions,
    );
    return {
      directory: join(owned, "tree"),
      disposable: true,
      dispose: () => removeCheckout(projectRoot, owned),
    };
  } catch (error) {
    if (parent !== undefined) await removeCheckout(projectRoot, parent);
    if (options.signal?.aborted) throw new ReviewCancelledError("Review cancelled by user.");
    const reason = error instanceof Error ? error.message : String(error);
    options.onWarning?.(
      `Reviewing in the live checkout because a pinned checkout of ${commit} could not be created; local edits during the review can prevent verified coverage. ${reason}`,
    );
    return live;
  }
}

// Best effort: cleanup must not replace the review's own result or error.
async function removeCheckout(projectRoot: string, parent: string): Promise<void> {
  const tree = join(parent, "tree");
  // Git would follow a link here and could remove another worktree with its uncommitted files.
  try {
    if ((await lstat(parent)).isSymbolicLink()) return;
    if ((await lstat(tree)).isSymbolicLink()) await unlink(tree);
  } catch (error) {
    const isMissing = error instanceof Error && "code" in error && error.code === "ENOENT";
    if (!isMissing) return;
  }
  // Git owns the worktree registration, so it removes the tree before the directory goes. A
  // cancelled "worktree add" can leave the tree locked, and only a second --force removes that.
  await execa("git", ["worktree", "remove", "--force", "--force", tree], {
    cwd: projectRoot,
    ...childEnvironment("repository"),
    reject: false,
  }).catch(() => {});
  await rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
}
