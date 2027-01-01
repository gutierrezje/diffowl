import { extname } from "node:path";
import { execa } from "execa";
import { currentStagedDiffId } from "../git/diff.js";
import { reviewFileFilter } from "./context.js";
import { MAX_CONTEXT_FILE_BYTES } from "./context-excerpts.js";
import { gitFileEntries, indexDigest, readGitBlobs } from "./context-source.js";
import { isTestFile } from "./related-tests.js";
import type { ReviewExecutorOptions } from "./types.js";

// An exploration request must never download missing objects in a partial clone.
const LOCAL_GIT = { GIT_NO_LAZY_FETCH: "1" };
// Support for more review languages must not expand the files a backend can request.
const EXPLORATION_EXTENSIONS = new Set([
  ".c",
  ".cjs",
  ".cc",
  ".cpp",
  ".cts",
  ".cs",
  ".go",
  ".h",
  ".hpp",
  ".java",
  ".js",
  ".jsx",
  ".kt",
  ".mjs",
  ".mts",
  ".php",
  ".py",
  ".rb",
  ".rs",
  ".swift",
  ".ts",
  ".tsx",
]);
const MAX_SEARCH_FILES = 10_000;
const MAX_SEARCH_BYTES = 64 * 1024 * 1024;

export const REVIEW_FILE_GUIDANCE =
  "File tools cover only a filtered, size-limited Git snapshot. Failed reads and empty searches do not prove absence.";

// Only Git supplies object IDs. Model text is never a Git argument or a filesystem path.
// Shallow reviews use the prompt alone. Both depths check a supplied staged snapshot.
export async function openReviewFiles(
  { review, snapshot }: ReviewExecutorOptions,
  signal: AbortSignal,
) {
  const shallow = review.depth === "shallow";
  if (shallow && snapshot?.source.kind !== "git-index") return;
  if (!snapshot || snapshot.source.kind === "worktree")
    throw new Error("Default depth requires a pinned Git snapshot.");
  const { root, source } = snapshot;
  const staged = source.kind === "git-index";
  if (staged !== (review.target.kind === "staged"))
    throw new Error("Git snapshot does not match the review target.");
  if (!shallow) await checkLocalGit(root, signal);
  const commit = staged ? null : source.sha;
  let env: NodeJS.ProcessEnv = LOCAL_GIT;
  if (staged) {
    if (!source.pinned) throw new Error("Staged review requires a pinned Git index.");
    env = { ...LOCAL_GIT, GIT_INDEX_FILE: source.pinned.indexFile };
    const [current, pinnedIndex, liveIndex] = await Promise.all([
      currentStagedDiffId(root, signal),
      !shallow && indexDigest(root, { signal, env }),
      !shallow && indexDigest(root, { signal, env: LOCAL_GIT }),
    ]);
    if (source.pinned.stagedDiffId !== current || pinnedIndex !== liveIndex)
      throw new Error("The staged diff changed while preparing the review. Retry the review.");
  }
  if (shallow) return;

  const sizes = new Map<string, number | null>();
  const inventory = new Map<string, string>();
  let listed = false;
  const shouldReviewFile = reviewFileFilter(review.config);
  const eligible = (path: string) =>
    !path.includes("\\") &&
    EXPLORATION_EXTENSIONS.has(extname(path).toLowerCase()) &&
    !/(?:^|\/)(?:\.|_agents?\/|(?:credentials?|secrets?|private[._-]?keys?)[./_-])/i.test(path) &&
    shouldReviewFile(path);

  return { select };

  async function select({
    paths,
    search,
    maxTotalBytes = MAX_SEARCH_BYTES,
  }: {
    paths: readonly string[];
    search: boolean;
    maxTotalBytes?: number;
  }) {
    // Cache only the search window. Exact reads beyond it still take priority.
    const entries = new Map<string, string>();
    const wanted = new Set<string>();
    for (const value of paths) {
      if (entries.size + wanted.size >= MAX_SEARCH_FILES) break;
      if (!eligible(value)) continue;
      const oid = inventory.get(value);
      if (oid) entries.set(value, oid);
      else if (!listed || inventory.size === MAX_SEARCH_FILES) wanted.add(value);
    }
    const list = search && !listed;
    // Tests get only the room that the implementation leaves.
    const tests = new Map<string, string>();
    if (list || wanted.size) {
      for await (const { mode, path, oid } of gitFileEntries(root, commit, { signal, env })) {
        const requested = wanted.delete(path);
        if (mode === "100644" || mode === "100755") {
          if (requested) entries.set(path, oid);
          if (list && eligible(path)) {
            const group = isTestFile(path) ? tests : inventory;
            if (group.size < MAX_SEARCH_FILES) group.set(path, oid);
          }
        }
        if (!wanted.size && (!list || inventory.size === MAX_SEARCH_FILES)) break;
      }
    }
    for (const [path, oid] of tests) {
      if (inventory.size >= MAX_SEARCH_FILES) break;
      inventory.set(path, oid);
    }
    if (search) {
      listed = true;
      for (const [path, oid] of inventory) {
        if (entries.size >= MAX_SEARCH_FILES) break;
        entries.set(path, oid);
      }
    }

    const blobs = readGitBlobs(root, entries, MAX_CONTEXT_FILE_BYTES, signal, {
      env: LOCAL_GIT,
      textOnly: true,
      maxTotalBytes: Math.min(maxTotalBytes, MAX_SEARCH_BYTES),
      sizes,
    });
    return { entries, blobs };
  }
}

// Older Git ignores GIT_NO_LAZY_FETCH. It can still explore a full clone safely.
async function checkLocalGit(root: string, signal: AbortSignal) {
  const options = { cwd: root, cancelSignal: signal, reject: false } as const;
  const probe = await execa("git", ["--no-lazy-fetch", "--version"], options);
  if (probe.exitCode === 0) return;
  const config = await execa(
    "git",
    [
      "config",
      "--name-only",
      "--get-regexp",
      "^(extensions[.]partialclone|remote[.].*[.](promisor|partialclonefilter))$",
    ],
    options,
  );
  if (config.exitCode !== 1)
    throw new Error(
      "File exploration in a partial clone requires Git with --no-lazy-fetch. Upgrade Git or use --depth shallow.",
    );
}
