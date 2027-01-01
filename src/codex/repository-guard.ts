import { createHash } from "node:crypto";
import { createReadStream, type BigIntStats } from "node:fs";
import { lstat, readFile, readlink, stat } from "node:fs/promises";
import { dirname, posix, relative, resolve } from "node:path";
import { execa } from "execa";
import { GENERATED_IGNORE_RULES } from "../config.js";
import {
  type ChildEnvironment,
  childEnvironment,
  disposableCheckoutGit,
} from "../git/environment.js";

const DIFFOWL_RUNTIME_PATHS = new Set([
  ".diffowl/state.db",
  ".diffowl/state.db-wal",
  ".diffowl/state.db-shm",
  ".diffowl/hook.log",
  ".diffowl/hook-review.lock",
  ".diffowl/active-hook-review.json",
  ".diffowl/last-hook-status.json",
  ".diffowl/policy-acknowledgements.json",
]);

export type RepositoryStateEntry = {
  path: string;
  sha256: string;
  status: string;
};

export type RepositoryState = {
  sha256: string;
  headSha: string;
  paths: readonly string[];
  entries: readonly RepositoryStateEntry[];
};

export type RepositoryStateComparison =
  | { kind: "unchanged" }
  | { kind: "changed"; changedPaths: readonly string[] };

type GitOptions = ChildEnvironment & { cwd: string };

export type RepositoryStateOptions = {
  ignoredPaths?: "metadata" | "content" | undefined;
  preferencePaths?: readonly string[];
  /**
   * True when the directory is a review's disposable checkout. Git then finds it from its own
   * Git entry alone, never through a binding to the checkout this process was started in.
   */
  disposable?: boolean | undefined;
  signal?: AbortSignal;
};

export interface RepositoryCheckDeadline {
  signal: AbortSignal;
  clear: () => void;
}

/**
 * Limits the repository check that follows a review. After a successful review, the check can use
 * the rest of the review's deadline. Once the review has failed, or when it is stopped, the check
 * has `cleanupMs` left to finish.
 */
export function startRepositoryCheckDeadline(options: {
  review: AbortSignal;
  failed: boolean;
  cleanupMs: number;
  error: Error;
}): RepositoryCheckDeadline {
  const check = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const start = () => {
    timer ??= setTimeout(() => check.abort(options.error), options.cleanupMs);
  };
  if (options.failed || options.review.aborted) start();
  else options.review.addEventListener("abort", start, { once: true });
  return {
    signal: check.signal,
    clear: () => {
      clearTimeout(timer);
      options.review.removeEventListener("abort", start);
    },
  };
}

export async function captureRepositoryState(
  directory: string,
  options: RepositoryStateOptions = {},
): Promise<RepositoryState> {
  options.signal?.throwIfAborted();
  const locks = { GIT_OPTIONAL_LOCKS: "0" };
  // A live checkout is guarded through the default index, the one a reviewer process can reach.
  const git: GitOptions =
    options.disposable === true
      ? disposableCheckoutGit(directory, locks)
      : { cwd: directory, ...childEnvironment("repository", locks) };
  const headOptions = { ...git, reject: false };
  if (options.signal)
    Object.assign(headOptions, { cancelSignal: options.signal, forceKillAfterDelay: 100 });
  const statusArgs = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
  // Windows denies opening the index while another Git process replaces it. The working tree
  // diff can rewrite the index even without optional locks, so it runs before the other reads.
  const unstagedDiff = await runGit(
    git,
    ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--"],
    options.signal,
  );
  const [statusOutput, ignoredOutput, stagedDiff, headSha, prefix] = await settleOperations([
    runGit(git, statusArgs, options.signal),
    options.ignoredPaths
      ? runGit(
          git,
          // The repository-wide pathspec is ours, even in a literal-pathspec shell.
          [
            "--no-literal-pathspecs",
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
            "--",
            ":/",
          ],
          options.signal,
        )
      : Promise.resolve(""),
    runGit(
      git,
      ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--"],
      options.signal,
    ),
    execa("git", ["rev-parse", "HEAD"], headOptions).then((result) =>
      result.exitCode === 0 ? result.stdout.trim() : "<NO_HEAD>",
    ),
    runGit(git, ["rev-parse", "--show-prefix"], options.signal),
  ]);
  options.signal?.throwIfAborted();
  const { statuses, metadataPaths } = parseStatus(statusOutput, prefix);
  // An ignored replacement can share a staged deletion or rename's path.
  // Keep its read policy independent of the status shown in diagnostics.
  for (const path of ignoredOutput.split("\0")) {
    if (!path) continue;
    metadataPaths.add(path);
    if (!statuses.has(path)) statuses.set(path, "!!");
  }
  // DiffOwl can add this file during a review. Rules that someone edited still count.
  for (const [path, status] of statuses) {
    if (status !== "!!" && status !== "??") continue;
    if (!/(?:^|\/)\.diffowl\/\.gitignore$/.test(path)) continue;
    if (await hasGeneratedIgnoreRules(resolve(directory, path))) statuses.delete(path);
  }
  const preferences = new Set(options.preferencePaths?.map((path) => relative(directory, path)));
  for (const path of preferences) {
    if (!statuses.has(path)) statuses.set(path, "!!");
  }
  // Other DiffOwl processes can write runtime files in any project in the checkout.
  for (const [path, status] of statuses) {
    if (status !== "!!" && status !== "??") continue;
    const local = path.slice(path.lastIndexOf("/.diffowl/") + 1);
    if (isRuntimePath(local)) statuses.delete(path);
  }
  const paths = [...statuses.keys()].sort();
  // Large file trees can exceed the process's open-file limit.
  const entries: RepositoryStateEntry[] = [];
  const batchSize = 32;
  for (let i = 0; i < paths.length; i += batchSize) {
    options.signal?.throwIfAborted();
    const batch = await settleOperations(
      paths.slice(i, i + batchSize).map(async (path) => {
        const status = statuses.get(path)!;
        const mode = preferences.has(path)
          ? "preferences"
          : options.ignoredPaths === "metadata" && metadataPaths.has(path)
            ? "metadata"
            : "content";
        const sha256 = await hashPath(directory, path, status, mode, options.signal);
        return { path, status, sha256 };
      }),
    );
    entries.push(...batch);
  }
  const sha256 = hashSnapshot(entries, stagedDiff, unstagedDiff, headSha);
  options.signal?.throwIfAborted();
  return { sha256, headSha, paths, entries };
}

export function compareRepositoryStates(
  before: RepositoryState,
  after: RepositoryState,
): RepositoryStateComparison {
  if (before.sha256 === after.sha256) return { kind: "unchanged" };
  const beforeEntries = new Map(before.entries.map((entry) => [entry.path, entry]));
  const afterEntries = new Map(after.entries.map((entry) => [entry.path, entry]));
  const paths = [...new Set([...before.paths, ...after.paths])].sort();
  const changedPaths = paths.filter(
    (path) => beforeEntries.get(path)?.sha256 !== afterEntries.get(path)?.sha256,
  );
  if (before.headSha !== after.headSha) changedPaths.push("<HEAD>");
  changedPaths.sort();
  // A partially staged file can keep the same status and working copy as its index changes.
  return { kind: "changed", changedPaths: changedPaths.length ? changedPaths : ["<Git diff>"] };
}

async function runGit(
  git: GitOptions,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  const gitOptions = { ...git };
  if (signal) Object.assign(gitOptions, { cancelSignal: signal, forceKillAfterDelay: 100 });
  const result = await execa("git", ["-c", "core.fsmonitor=false", ...args], gitOptions);
  return result.stdout;
}

/** Files that hooks, the OpenCode server, or another DiffOwl command can write during a review. */
function isRuntimePath(path: string): boolean {
  if (DIFFOWL_RUNTIME_PATHS.has(path)) return true;
  if (!path.startsWith(".diffowl/")) return false;
  const name = path.slice(".diffowl/".length);
  return (
    /^(?:reviews|impact|pending-reviews|pre-existing)\//.test(name) ||
    /^policy-acknowledgements\.json\.\d+\.[\da-f-]{36}\.tmp$/.test(name) ||
    /^active-hook-review\.json\.\d+\.tmp$/.test(name) ||
    /^\.hook\.log\.[\da-f-]{36}\.tmp$/.test(name) ||
    /^server\.pid(?:\.[\da-f-]{36})?$/.test(name) ||
    /^server\.lock(?:-journal|-wal|-shm)?$/.test(name)
  );
}

async function hasGeneratedIgnoreRules(path: string): Promise<boolean> {
  try {
    const stats = await lstat(path);
    // The size check avoids reading a large file, and the type check avoids following a link.
    if (!stats.isFile() || stats.size !== GENERATED_IGNORE_RULES.length) return false;
    return (await readFile(path, "utf8")) === GENERATED_IGNORE_RULES;
  } catch (error) {
    // hashPath reports a file that is missing or cannot be read.
    if (error instanceof Error && "code" in error) return false;
    throw error;
  }
}

function parseStatus(output: string, prefix: string) {
  // Porcelain v1 paths start at the Git root. ls-files and file reads start
  // at the project directory, which may be nested in a larger checkout.
  const projectPath = (path: string) => (prefix ? posix.relative(prefix, path) : path);
  const statuses = new Map<string, string>();
  // A removed path can hold a replacement that ls-files missed. A rename
  // removes only the source. Its destination still needs a content hash.
  const metadataPaths = new Set<string>();
  const records = output.split("\0");
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record === undefined || record === "") continue;
    const status = record.slice(0, 2);
    const path = projectPath(record.slice(3));
    // git rm --cached can produce both a staged deletion and an untracked
    // or ignored entry for one path. The tracked change takes precedence.
    if (path === "" || (status === "??" && statuses.has(path))) continue;
    statuses.set(path, status);
    if (status.includes("D")) metadataPaths.add(path);
    if (status.includes("R") || status.includes("C")) {
      const original = records[index + 1];
      if (original !== undefined && original !== "") {
        const source = projectPath(original);
        statuses.set(source, status);
        if (status.includes("R")) metadataPaths.add(source);
        index += 1;
      }
    }
  }
  return { statuses, metadataPaths };
}

async function hashPath(
  directory: string,
  path: string,
  status: string,
  mode: "content" | "metadata" | "preferences",
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  // A preference file on another Windows drive has no relative path and stays absolute.
  const absolutePath = resolve(directory, path);
  try {
    if (mode !== "content") {
      const stats = await lstat(absolutePath, { bigint: true });
      let metadata = fileMetadata(stats);
      // Preference loading follows the link. Other ignored links stay opaque.
      if (mode === "preferences" && stats.isSymbolicLink()) {
        const target = await stat(absolutePath, { bigint: true })
          .then(fileMetadata)
          .catch(async (error: NodeJS.ErrnoException) => {
            if (!isMissingFile(error)) throw error;
            if (process.platform !== "win32") return error.code;
            const end = await followLinks(absolutePath, signal);
            return (await isBlockedByFile(dirname(end), signal)) ? "ENOTDIR" : error.code;
          });
        metadata += `\0${target}`;
      }
      return digest(`metadata\0${status}\0${metadata}`);
    }
    const stats = await lstat(absolutePath);
    if (stats.isSymbolicLink()) {
      return digest(`symlink\0${status}\0${await readlink(absolutePath)}`);
    }
    if (stats.isFile()) {
      return hashFile(absolutePath, status, stats.mode, signal);
    }
    return digest(`other\0${status}\0${stats.mode}\0${stats.size}\0${stats.mtimeMs}`);
  } catch (error) {
    // A missing preference is valid, but a non-directory parent prevents loading it.
    if (!isMissingFile(error)) throw error;
    const code =
      mode === "preferences" && (await isBlockedByFile(dirname(absolutePath), signal))
        ? "ENOTDIR"
        : error.code;
    return digest(`${code}\0${status}`);
  }
}

/**
 * Returns where a chain of links ends on Windows, even if nothing is there. Elsewhere, resolving
 * "missing/../name" as text can name a file that the system never reaches.
 */
async function followLinks(path: string, signal?: AbortSignal): Promise<string> {
  const seen = new Set<string>();
  let current = path;
  while (!seen.has(current)) {
    signal?.throwIfAborted();
    seen.add(current);
    try {
      current = resolve(dirname(current), await readlink(current));
    } catch (error) {
      // EINVAL means that the path is not a link.
      if (isMissingFile(error)) break;
      if (error instanceof Error && "code" in error && error.code === "EINVAL") break;
      throw error;
    }
  }
  return current;
}

/**
 * Returns whether a regular file takes the place of a directory or one of its parents. Windows
 * reports ENOENT for a path below a regular file, where POSIX reports ENOTDIR.
 */
async function isBlockedByFile(
  directory: string,
  signal?: AbortSignal,
  seen = new Set<string>(),
): Promise<boolean> {
  for (let current = directory; current !== dirname(current); current = dirname(current)) {
    // Links can lead back to a directory that was already checked.
    if (seen.has(current)) return false;
    seen.add(current);
    try {
      return !(await stat(current)).isDirectory();
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
    if (process.platform !== "win32") continue;
    // A link that leads nowhere is also missing, but its target can be blocked.
    const end = await followLinks(current, signal);
    if (end !== current) return isBlockedByFile(end, signal, seen);
  }
  return false;
}

function fileMetadata(stats: BigIntStats): string {
  return [stats.dev, stats.ino, stats.mode, stats.size, stats.mtimeNs, stats.ctimeNs].join("\0");
}

async function hashFile(
  path: string,
  status: string,
  mode: number,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  hash.update(`file\0${status}\0${mode}\0`);
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest("hex");
}

function hashSnapshot(
  entries: readonly RepositoryStateEntry[],
  stagedDiff: string,
  unstagedDiff: string,
  headSha: string,
): string {
  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update(entry.path);
    hash.update("\0");
    hash.update(entry.status);
    hash.update("\0");
    hash.update(entry.sha256);
    hash.update("\0");
  }
  // The two labels are swapped. They only separate the diffs, and review evidence records this
  // hash, so correcting them would change every value for no gain.
  hash.update("staged\0");
  hash.update(unstagedDiff);
  hash.update("\0unstaged\0");
  hash.update(stagedDiff);
  hash.update("\0head\0");
  hash.update(headSha);
  return hash.digest("hex");
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function isMissingFile(cause: unknown): cause is NodeJS.ErrnoException {
  return (
    cause instanceof Error &&
    "code" in cause &&
    (cause.code === "ENOENT" || cause.code === "ENOTDIR")
  );
}

// Wait for every owned Git process or file stream, including after one fails.
async function settleOperations<const T extends readonly unknown[]>(operations: {
  [K in keyof T]: Promise<T[K]>;
}): Promise<T> {
  try {
    return await Promise.all(operations);
  } finally {
    await Promise.allSettled(operations);
  }
}
