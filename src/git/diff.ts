import { execa } from "execa";
import { createHash, type Hash } from "node:crypto";
import { Transform } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { copyFile, lstat, mkdtemp, realpath, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { z } from "zod";
import {
  emptyBlobIds,
  parseDiff,
  parseDiffPatches,
  unescapePath,
  type DiffPatch,
  type DiffResult,
} from "./patch.js";

export {
  hidesChange,
  parseDiff,
  parseDiffPatches,
  parseGitDiffLine,
  parseCombinedDiffLine,
  unescapePath,
} from "./patch.js";
export type { DiffFile, DiffPatch, DiffResult } from "./patch.js";

export interface BranchDiffResult {
  baseRef: string;
  baseCommit: string;
  mergeBaseCommit: string;
  headCommit: string;
  diff: DiffResult;
}

export interface CommitComparison {
  baseCommit: string | null;
  headCommit: string;
  diff: DiffResult;
  /**
   * A two-parent merge is compared with the automatic merge of its parents, so its review covers
   * only conflict resolutions and edits no parent made (#242). Other commits use the first parent.
   */
  scope: "first-parent" | "merge";
}

interface GitDiffSpawnOptions {
  stdout?: { transform: Transform };
  maxBuffer: number;
  stripFinalNewline: false;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  cancelSignal?: AbortSignal;
  timeout?: number;
  detached?: boolean;
}

interface TimedSpawnOptions {
  timeout: number;
  detached?: boolean;
}

const MAX_DIFF_OUTPUT_BYTES = 2 * 1024 * 1024;
/** Larger than the review limit, because a driver can shrink a large diff until it fits there. */
const MAX_COMPARISON_OUTPUT_BYTES = 32 * 1024 * 1024;
const MaxBufferErrorSchema = z.object({
  isMaxBuffer: z.literal(true),
  stdout: z.string(),
});

export async function getLastCommitDiff(): Promise<DiffResult> {
  return getCommitDiff("HEAD");
}

export async function getCommitDiff(ref: string, cwd?: string): Promise<DiffResult> {
  return (await getCommitComparison(ref, cwd)).diff;
}

type IncludePath = (path: string) => boolean;

export async function getCommitComparison(
  ref: string,
  cwd?: string,
  includePath?: IncludePath,
): Promise<CommitComparison> {
  const headCommit = await resolveCommitRef(ref, cwd);
  const [baseCommit = null, ...otherParents] = await resolveParents(headCommit, cwd);
  const secondParent = otherParents.length === 1 ? otherParents[0] : undefined;
  if (baseCommit !== null && secondParent !== undefined) {
    const diff = await withScratchObjectStore(cwd, async (env) => {
      const { tree } = await resolveAutoMerge(baseCommit, secondParent, cwd, env);
      return readReviewDiff(["diff", "--stat", "--patch", tree, headCommit], cwd, includePath, {
        env,
      });
    });
    return {
      baseCommit,
      headCommit,
      diff,
      scope: "merge",
    };
  }
  const command: [string, ...string[]] = baseCommit
    ? ["diff", "--stat", "--patch", baseCommit, headCommit]
    : ["show", "--format=", "--root", "--stat", "--patch", headCommit];
  return {
    baseCommit,
    headCommit,
    diff: await readReviewDiff(command, cwd, includePath),
    scope: "first-parent",
  };
}

/**
 * The tree Git's default (ort) merge produces for two commits. Conflicted paths keep their
 * conflict markers, so a diff against the recorded merge shows how each conflict was resolved.
 * Run it inside `withScratchObjectStore`, which receives the objects the merge writes.
 */
export async function resolveAutoMerge(
  first: string,
  second: string,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<{ tree: string; conflicted: boolean }> {
  // Exit 1 reports conflicts; the tree on the first line is still the merge result.
  const result = await execa(
    "git",
    ["merge-tree", "--write-tree", "--no-messages", first, second],
    cwd ? { cwd, env, reject: false } : { env, reject: false },
  );
  const tree = result.stdout.split("\n")[0]?.trim() ?? "";
  if ((result.exitCode !== 0 && result.exitCode !== 1) || !/^[0-9a-f]{40,64}$/.test(tree)) {
    throw new Error(
      `git merge-tree --write-tree failed for ${first} and ${second}; merge commit review requires Git 2.38 or later. ${result.stderr}`.trim(),
    );
  }
  return { tree, conflicted: result.exitCode === 1 };
}

/**
 * Runs `use` with Git writing new objects to a temporary store that reads the repository's
 * objects as an alternate, so synthesizing a merge never changes the repository.
 */
export async function withScratchObjectStore<T>(
  cwd: string | undefined,
  use: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const { stdout: objects } = await execa(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
    cwd ? { cwd } : {},
  );
  const scratch = await mkdtemp(join(tmpdir(), "diffowl-merge-objects-"));
  try {
    return await use({
      GIT_OBJECT_DIRECTORY: scratch,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [objects, process.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"]]
        .filter((path) => path !== undefined && path !== "")
        .join(delimiter),
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function getBranchDiff(
  baseRef?: string,
  cwd?: string,
  includePath?: IncludePath,
): Promise<BranchDiffResult> {
  const selectedBaseRef = baseRef ?? (await resolveDefaultBranchRef(cwd));
  const baseCommit = await resolveCommitRef(selectedBaseRef, cwd);
  const headCommit = await resolveCommitRef("HEAD", cwd);
  const { stdout } = await execa("git", ["merge-base", baseCommit, headCommit], cwd ? { cwd } : {});
  const mergeBaseCommit = stdout.trim();
  const diff = await readReviewDiff(
    ["diff", "--stat", "--patch", `${mergeBaseCommit}..${headCommit}`],
    cwd,
    includePath,
  );

  return {
    baseRef: selectedBaseRef,
    baseCommit,
    mergeBaseCommit,
    headCommit,
    diff,
  };
}

async function readReviewDiff(
  command: readonly [string, ...string[]],
  cwd: string | undefined,
  includePath?: IncludePath,
  { env: sourceEnv, records }: { env?: NodeJS.ProcessEnv; records?: Hash } = {},
): Promise<DiffResult> {
  // Read the source modes, object IDs and exact path bytes from the same Git
  // snapshot as the patch. Only decoded names participate in policy matching.
  const entries: Buffer[] = [];
  let entryBytes = 0;
  let includedRecords = 0;
  const raw = await collectGitDiff(command, cwd, {
    ...(sourceEnv && { env: sourceEnv }),
    ...((includePath || records) && {
      onRawRecord(line: Buffer) {
        records?.update(line).update("\n");
        if (!includePath) return;
        // Unmerged paths (U) affect index identity but have no staged patch to review.
        if (line[line.indexOf("\t") - 1] === "U".charCodeAt(0)) return;
        // The final field is the destination for a rename or copy, otherwise the changed path.
        const path = unescapePath(line.toString("utf8", line.lastIndexOf("\t") + 1));
        if (includePath(path)) {
          includedRecords++;
          return;
        }
        if (entryBytes > MAX_DIFF_OUTPUT_BYTES) return;
        const entry = removedSourceEntry(line, includePath);
        if (!entry) return;
        entryBytes += entry.length;
        if (entryBytes <= MAX_DIFF_OUTPUT_BYTES) entries.push(entry);
      },
    }),
  });
  const diff = parseDiff(raw.stdout, raw.diagnostics, raw.confirmedEmptyId);
  // A textconv driver can render distinct blobs identically. Git still reports
  // the change in --raw, but emits no patch for the reviewer.
  if (
    includePath &&
    !raw.diagnostics.length &&
    includedRecords > diff.files.filter((file) => includePath(file.path)).length
  ) {
    throw new Error(
      "Git is missing a patch for an included change. Check the repository's textconv drivers.",
    );
  }
  // A truncated diff already blocks coverage, so comparing it would only cost time and memory.
  if (!diff.diagnostics?.length) {
    await markConvertedPatches(diff.patches ?? [], command, cwd, sourceEnv);
  }
  if (entryBytes > MAX_DIFF_OUTPUT_BYTES) {
    diff.diagnostics = [
      ...raw.diagnostics,
      "Rename source metadata exceeded the Git output limit.",
    ];
  }
  if (!entries.length) return diff;

  // An isolated index of just the old files gives Git a deletion-only diff
  // without pathspecs, argv size limits, or patches for unrelated removals.
  const scratch = await openPrivateIndex(cwd ?? process.cwd(), "empty");
  try {
    const env = { ...sourceEnv, GIT_INDEX_FILE: scratch.path };
    const git = { cwd: cwd ?? process.cwd(), env };
    const { stdout: emptyTree } = await execa("git", ["hash-object", "-t", "tree", "--stdin"], {
      ...git,
      input: "",
    });
    // Even a temporary index can trigger repository hooks and the file monitor.
    const gitOptions = [
      "-c",
      `core.hooksPath=${dirname(scratch.path)}`,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.splitIndex=false",
    ];
    await execa("git", [...gitOptions, "update-index", "--index-info"], {
      ...git,
      input: Buffer.concat(entries),
    });
    const deletions = await collectGitDiff(
      ["diff", "--cached", "-R", "--no-renames", "--patch", emptyTree],
      cwd,
      { env, gitOptions },
    );
    const truncated = deletions.diagnostics.length > 0;
    const patches = parseDiffPatches(deletions.stdout, {
      truncated,
      confirmedEmptyId: deletions.confirmedEmptyId,
    });
    if (!truncated && patches.length !== entries.length) {
      throw new Error("Git did not return every deletion for files renamed out of review scope.");
    }
    return {
      ...diff,
      files: [...diff.files, ...patches.map((patch) => patch.file)],
      patches: [...(diff.patches ?? []), ...patches],
      diagnostics: [...(diff.diagnostics ?? []), ...deletions.diagnostics],
    };
  } finally {
    await scratch.dispose();
  }
}

/**
 * Marks patches that a textconv driver changed. The reviewer keeps the driver's output, and the
 * unconverted diff only shows where it differs. Checking `git config` for drivers first would miss
 * some, because `git config` and `git diff` can read different files.
 */
async function markConvertedPatches(
  patches: DiffPatch[],
  command: readonly [string, ...string[]],
  cwd: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
): Promise<void> {
  const { stdout, diagnostics } = await collectGitDiff([...command, "--no-textconv"], cwd, {
    ...(env && { env }),
    maxBuffer: MAX_COMPARISON_OUTPUT_BYTES,
  });
  // The output limit can cut the last patch where it happens to match the driver's version.
  const complete = diagnostics.length
    ? stdout.slice(0, stdout.lastIndexOf("\ndiff --") + 1)
    : stdout;
  const unconverted = new Map(
    parseDiffPatches(complete).map((patch) => [patch.file.path, patch.raw]),
  );
  for (const patch of patches) {
    // Without an index line the contents are the same, so there was nothing to convert.
    if (!patch.raw.includes("\nindex ")) continue;
    if (unconverted.get(patch.file.path) !== patch.raw) patch.converted = true;
  }
}

function removedSourceEntry(line: Buffer, includePath: IncludePath): Buffer | undefined {
  // Git quotes tabs and newlines in raw paths. update-index --index-info
  // accepts that same quoting, including when core.quotePath is disabled.
  const headerEnd = line.indexOf("\t");
  const rename = /^:(\d+) \d+ ([a-f0-9]+) [a-f0-9]+ R\d+$/.exec(
    line.toString("ascii", 0, headerEnd),
  );
  if (!rename) return;
  const separator = line.indexOf("\t", headerEnd + 1);
  if (separator < 0) throw new Error("Missing destination in Git rename record");
  const source = line.subarray(headerEnd + 1, separator);
  if (!includePath(unescapePath(source.toString()))) return;
  return Buffer.concat([Buffer.from(`${rename[1]} ${rename[2]}\t`), source, Buffer.from("\n")]);
}

export async function resolveDefaultBranchRef(cwd?: string): Promise<string> {
  try {
    const { stdout } = await execa(
      "git",
      ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
      cwd ? { cwd } : {},
    );
    if (stdout.trim() !== "") return stdout.trim();
  } catch {
    // Fall through to conventional local branch names.
  }

  for (const ref of ["main", "master"]) {
    try {
      await resolveCommitRef(ref, cwd);
      return ref;
    } catch {
      // Try the next conventional branch name.
    }
  }

  throw new Error(
    "Could not detect a default branch. Set origin/HEAD or pass an explicit base ref.",
  );
}

export async function resolveCommitRef(ref: string, cwd?: string): Promise<string> {
  const trimmed = ref.trim();
  if (trimmed === "") {
    throw new Error("Commit ref must not be empty.");
  }

  try {
    const { stdout } = await execa(
      "git",
      ["rev-parse", "--verify", "--quiet", "--end-of-options", `${trimmed}^{commit}`],
      cwd ? { cwd } : {},
    );
    return stdout.trim();
  } catch {
    throw new Error(`Invalid commit ref: ${ref}`);
  }
}

/** The commit at HEAD, or null before the first commit. Fails when Git cannot read it. */
export async function readHeadCommit(cwd: string): Promise<string | null> {
  try {
    return await resolveCommitRef("HEAD", cwd);
  } catch (error) {
    const { exitCode } = await execa("git", ["rev-parse", "--verify", "--quiet", "HEAD"], {
      cwd,
      reject: false,
    });
    // Git exits with 1 when the branch has no commit. It still prints the ID of a missing commit.
    if (exitCode === 1) return null;
    throw error;
  }
}

/** The ID of each commit's files as a whole. Commits that Git no longer has are left out. */
export async function readCommitTrees(
  commits: string[],
  cwd: string,
): Promise<Map<string, string>> {
  const { stdout } = await execa("git", ["cat-file", "--batch-check"], {
    cwd,
    input: commits.map((commit) => `${commit}^{tree}\n`).join(""),
  });
  const trees = new Map<string, string>();
  for (const [index, line] of stdout.split("\n").entries()) {
    const [id, type] = line.split(" ");
    if (id !== undefined && type === "tree") trees.set(commits[index]!, id);
  }
  return trees;
}

async function resolveParents(commit: string, cwd?: string): Promise<string[]> {
  const { stdout } = await execa(
    "git",
    ["rev-list", "--parents", "-n", "1", commit],
    cwd ? { cwd } : {},
  );
  return stdout.trim().split(/\s+/).slice(1);
}

/** Pin the caller's index for all readers, even if a hook temporarily swaps it. */
export function openStagedIndex(root: string) {
  return openPrivateIndex(root, "staged");
}

async function openPrivateIndex(root: string, source: "staged" | "empty") {
  const { stdout } = await execa(
    "git",
    ["rev-parse", "--git-path", "index", "--is-bare-repository"],
    { cwd: root, stripFinalNewline: false },
  );
  // Paths can contain newlines. Only the final line is the bare-repository flag.
  const match = /^(.*)\n(true|false)\n$/s.exec(stdout);
  if (!match) throw new Error("Cannot determine the Git index location.");
  const original = source === "staged" ? resolve(root, match[1]!) : undefined;
  let worktree: string | undefined;
  if (match[2] === "false") {
    const top = await execa("git", ["rev-parse", "--show-toplevel"], {
      cwd: root,
      stripFinalNewline: false,
    });
    worktree = await realpath(top.stdout.slice(0, -1));
  }

  try {
    const temp = await realpath(tmpdir());
    if (await outsideWorktrees(temp, worktree)) return await createIndex(temp, original);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error)) throw error;
    if (
      !["ENOENT", "ENOTDIR", "EACCES", "EROFS", "EPERM", "ENOSPC", "EDQUOT"].includes(
        String(error.code),
      )
    )
      throw error;
  }

  const gitDir = await execa("git", ["rev-parse", "--absolute-git-dir"], {
    cwd: root,
    stripFinalNewline: false,
  });
  const metadata = await realpath(gitDir.stdout.slice(0, -1));
  if (!(await outsideWorktrees(metadata, worktree)))
    throw new Error("Set TMPDIR to a directory outside any Git worktree.");
  return createIndex(metadata, original);
}

async function createIndex(parent: string, original?: string) {
  const scratch = mkdtempSync(join(parent, "diffowl-index-"));
  // A forced CLI exit cannot wait for the review's async finally block.
  const onExit = () => {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // Preserve the interrupt exit code if cleanup fails.
    }
  };
  process.once("exit", onExit);
  const dispose = async () => {
    await rm(scratch, { recursive: true, force: true });
    process.off("exit", onExit);
  };
  try {
    const copy = join(scratch, "index");
    const index = { path: copy, dispose };
    if (!original) return index;
    try {
      await copyFile(original, copy);
    } catch (error) {
      // Git treats an absent index in a new repository as empty.
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return index;
      throw error;
    }
    // A newer index timestamp can make Git reuse unstaged bytes for a file
    // with matching stats. Force Git's racy-clean check. Zero disables it.
    await utimes(copy, 1, 1);
    return index;
  } catch (error) {
    await dispose();
    throw error;
  }
}

// A concurrent git add must never collect the private index. Separate Git
// directories and temporary directories can both lie inside other checkouts.
async function outsideWorktrees(parent: string, worktree: string | undefined) {
  for (let dir = parent; ; dir = dirname(dir)) {
    const marker = await lstat(join(dir, ".git")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (marker) return false;
    // A linked checkout can itself live under another repository's .git.
    if (basename(dir) === ".git" || dir === dirname(dir)) break;
  }
  // An explicit worktree can lack a .git marker.
  if (!worktree) return true;
  const path = relative(worktree, parent);
  return (
    path === ".." ||
    path.startsWith(`..${sep}`) ||
    isAbsolute(path) ||
    path.split(sep).includes(".git")
  );
}

export interface StagedDiffOptions {
  /**
   * Kills the git process and rejects after this many milliseconds. Off by default, because the
   * interactive review path should wait for whatever the repository's diff drivers need. Callers
   * on a latency-bound path — `findings summary` at session start — must set it: a textconv or LFS
   * diff driver can make `git diff --staged` take arbitrarily long, and `maxBuffer` bounds only the
   * output size, never the runtime.
   */
  timeoutMs?: number;
}

const STAGED_DIFF = ["diff", "--staged", "--stat", "--patch"] as const;

export async function getStagedDiff(
  cwd?: string,
  options: StagedDiffOptions = {},
): Promise<DiffResult> {
  const raw = await collectGitDiff(STAGED_DIFF, cwd, options);
  return parseDiff(raw.stdout, raw.diagnostics, raw.confirmedEmptyId);
}

// Capture the identity in the same Git invocation as the patch, before its
// output limit. Index entries alone miss HEAD changes and intent-to-add flags.
export async function getStagedComparison(
  root: string,
  indexFile?: string,
  includePath?: IncludePath,
) {
  const records = createHash("sha256");
  const diff = await readReviewDiff(STAGED_DIFF, root, includePath, {
    records,
    ...(indexFile && { env: { GIT_INDEX_FILE: indexFile } }),
  });
  return {
    diff,
    stagedDiffId: records.digest("hex"),
  };
}

export async function currentStagedDiffId(root: string, signal: AbortSignal) {
  const records = createHash("sha256");
  await collectGitDiff(["diff", "--staged", "--no-textconv"], root, {
    onRawRecord(line) {
      records.update(line).update("\n");
    },
    signal,
    env: { GIT_NO_LAZY_FETCH: "1" },
  });
  return records.digest("hex");
}

export class StagedDiffChangedError extends Error {}

/** Old staged reviews used Git's configured prefixes, submodule format and relative paths. */
export async function getLegacyStagedDiff(
  cwd: string | undefined,
  current: string,
  deadline: number,
): Promise<string | null> {
  const remaining = () => {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new Error("Timed out checking the legacy staged diff");
    return ms;
  };
  const config = await execa(
    "git",
    ["config", "--get-regexp", "^diff[.](srcprefix|dstprefix|submodule|relative)$"],
    {
      cwd: cwd ?? process.cwd(),
      timeout: remaining(),
      reject: false,
    },
  );
  if (config.exitCode === 1) return null;
  if (config.failed) throw config;

  let relativePrefix = "";
  if (/^diff\.relative(?:\s|$)/m.test(config.stdout)) {
    const relative = await execa("git", ["config", "--type=bool", "--get", "diff.relative"], {
      cwd: cwd ?? process.cwd(),
      timeout: remaining(),
    });
    if (relative.stdout === "true") {
      const prefix = await execa("git", ["rev-parse", "--show-prefix"], {
        cwd: cwd ?? process.cwd(),
        timeout: remaining(),
        stripFinalNewline: false,
        encoding: "buffer",
      });
      relativePrefix = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(prefix.stdout)
        .replace(/\n$/, "");
    }
  }

  // Git emits one colon-prefixed raw record per change before the diffstat.
  // Full object IDs, modes and paths identify the patch even if a hook swaps
  // the index for one read and restores it before the next.
  const read = async (legacyFormat: boolean) => {
    const records = createHash("sha256");
    const { stdout, diagnostics } = await collectGitDiff(STAGED_DIFF, cwd, {
      timeoutMs: remaining(),
      legacyFormat,
      onRawRecord(line) {
        if (!relativePrefix) {
          records.update(line).update("\n");
          return;
        }
        const text = line.toString("utf8");
        if (!Buffer.from(text).equals(line)) throw new Error("Cannot compare a non-UTF-8 Git path");
        const [header, ...paths] = text.split("\t");
        if (!header?.startsWith(":") || paths.length < 1 || paths.length > 2) {
          throw new Error("Invalid Git raw diff record");
        }
        const prefix = legacyFormat ? relativePrefix : "";
        const names = paths.map((path) => prefix + unescapePath(path, true));
        records.update(JSON.stringify([header, ...names]) + "\n");
      },
    });
    if (diagnostics.length) throw new Error(diagnostics.join(" "));
    return { records: records.digest("hex"), patch: stdout };
  };
  const legacy = await read(true);
  const confirmed = await read(false);
  if (confirmed.patch !== current || (!relativePrefix && legacy.records !== confirmed.records)) {
    throw new StagedDiffChangedError("Staged diff changed during the legacy comparison");
  }
  // A relative legacy view can omit changes outside the working directory. Its
  // hash is usable only when it covers the same full index as the confirmed patch.
  if (legacy.records !== confirmed.records) return null;
  return legacy.patch;
}

// Consume the raw preamble before Execa applies the patch byte limit.
// A single record can span chunks, and the first patch chunk can also contain records.
function separateRawRecords(onRecord: (line: Buffer) => void): Transform {
  let lineStart = true;
  let inPatch = false;
  let pending: Buffer = Buffer.alloc(0);
  const readRecords = (chunk: Buffer) => {
    const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let start = 0;
    for (let end = data.indexOf(0x0a); end !== -1; end = data.indexOf(0x0a, start)) {
      onRecord(data.subarray(start, end));
      start = end + 1;
    }
    pending = data.subarray(start);
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (inPatch) return done(null, chunk);
      let offset = 0;
      while (offset < chunk.length) {
        if (lineStart && chunk[offset] !== 0x3a) {
          inPatch = true;
          break;
        }
        const newline = chunk.indexOf(0x0a, offset);
        lineStart = newline !== -1;
        offset = lineStart ? newline + 1 : chunk.length;
      }
      try {
        readRecords(chunk.subarray(0, offset));
        if (inPatch && pending.length) throw new Error("Incomplete Git raw diff record");
        done(null, chunk.subarray(offset));
      } catch (error) {
        done(error instanceof Error ? error : new Error(String(error)));
      }
    },
  });
}

/**
 * Runs a `git diff` or `git show` command in the one output shape `parseDiff` reads. User settings
 * can change that shape: prefix settings rewrite the `a/` and `b/` paths, an external driver
 * replaces the patch, and forced color adds ANSI escapes even when stdout is a pipe. Textconv
 * stays enabled on purpose, so reviews see the same text the repository's diff drivers produce.
 * `readReviewDiff` marks patches a driver changed, because they may not show the whole change.
 * Submodules must use short patches, because log and diff formats omit or nest file headers.
 */
async function collectGitDiff(
  [subcommand, ...options]: readonly [string, ...string[]],
  cwd?: string,
  {
    timeoutMs,
    signal,
    env,
    legacyFormat,
    onRawRecord,
    gitOptions = [],
    maxBuffer = MAX_DIFF_OUTPUT_BYTES,
  }: {
    timeoutMs?: number;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
    legacyFormat?: boolean;
    onRawRecord?: (line: Buffer) => void;
    gitOptions?: string[];
    maxBuffer?: number;
  } = {},
): Promise<{ stdout: string; diagnostics: string[]; confirmedEmptyId?: string | undefined }> {
  const args = [
    ...gitOptions,
    "-c",
    "diff.noprefix=false",
    "-c",
    "diff.mnemonicprefix=false",
    subcommand,
    "--no-ext-diff",
    "--no-color",
    ...(legacyFormat ? [] : ["--no-relative"]),
    ...(legacyFormat ? [] : ["--src-prefix=a/", "--dst-prefix=b/", "--submodule=short"]),
    "--ignore-submodules=none",
    ...options,
    ...(onRawRecord ? ["--raw", "--no-abbrev"] : []),
  ];
  const spawnOptions: GitDiffSpawnOptions = {
    maxBuffer,
    stripFinalNewline: false,
  };
  if (onRawRecord) spawnOptions.stdout = { transform: separateRawRecords(onRawRecord) };
  if (signal) spawnOptions.cancelSignal = signal;
  if (cwd !== undefined) {
    spawnOptions.cwd = cwd;
  }
  if (env !== undefined) {
    spawnOptions.env = env;
  }
  if (timeoutMs !== undefined) {
    const timedOptions = timedSpawnOptions(timeoutMs);
    spawnOptions.timeout = timedOptions.timeout;
    if (timedOptions.detached !== undefined) {
      spawnOptions.detached = timedOptions.detached;
    }
  }
  const subprocess = execa("git", args, spawnOptions);
  const backstop =
    timeoutMs === undefined ? undefined : scheduleProcessTreeKill(subprocess, timeoutMs);

  try {
    const { stdout } = await subprocess;
    return { stdout: z.string().parse(stdout), diagnostics: [] };
  } catch (err) {
    const maxBufferError = MaxBufferErrorSchema.safeParse(err);
    if (maxBufferError.success) {
      const stdout = maxBufferError.data.stdout;
      // stderr can overflow before Git finishes the raw records. Only patch
      // output past the record filter proves that the preamble was complete.
      if (onRawRecord && (!options.includes("--patch") || !stdout)) {
        throw new Error("Git staged change records are incomplete.");
      }
      return {
        stdout,
        confirmedEmptyId:
          timeoutMs === undefined ? await confirmEmptyBlob(stdout, cwd, env) : undefined,
        diagnostics: [
          `Git diff output exceeded ${formatBytes(maxBuffer)}; review context includes the truncated output captured before the limit.`,
        ],
      };
    }
    throw err;
  } finally {
    if (backstop !== undefined) clearTimeout(backstop);
  }
}

// Only the trailing incomplete section can need object verification. Keep
// Git's normal patch format and byte budget, including for legacy staged hashes.
async function confirmEmptyBlob(raw: string, cwd?: string, env?: NodeJS.ProcessEnv) {
  const index = raw.lastIndexOf("\nindex ");
  if (index < 0 || index < raw.lastIndexOf("\ndiff --")) return;
  const ids = raw.slice(index + 1).match(/^index ([a-f0-9]{4,64})\.\.([a-f0-9]{4,64})\r?\n/);
  if (!ids) return;
  const prefix = /^0+$/.test(ids[1]!) ? ids[2]! : /^0+$/.test(ids[2]!) ? ids[1]! : undefined;
  if (!prefix || !emptyBlobIds.some((id) => id.startsWith(prefix))) return;
  const { stdout, failed } = await execa("git", ["rev-parse", "--disambiguate=" + prefix], {
    cwd: cwd ?? process.cwd(),
    env: env ?? {},
    reject: false,
  });
  // Multiple matches are newline-separated. Only a unique empty blob is proof.
  return !failed && emptyBlobIds.includes(stdout) ? prefix : undefined;
}

/**
 * execa's own `timeout` signals git and nothing else, which is not enough to bound the wait: a diff
 * driver git spawned (textconv, LFS) inherits git's stderr pipe, so it holds that pipe — and with it
 * the `await` above — open for its full runtime even after git itself is dead. Measured against a
 * `sleep 10` textconv driver, a 300ms execa timeout still settled at 10s. On Windows, where the
 * group kill below used to be a no-op, CI measured the same 10s.
 *
 * The real bound is killing the drivers too, and the two platforms reach them by opposite routes:
 *
 * - POSIX signals git's process group, which outlives git. So execa's timeout goes first — the
 *   caller gets an accurate "timed out" error rather than a bare SIGKILL — and the group kill a
 *   grace period later only cleans up whatever survived it.
 * - Windows has no process group to signal. `taskkill /T` walks the parent-PID tree instead, and
 *   that tree only exists while git is still in it: once execa's timeout has terminated git,
 *   taskkill cannot find the target and the orphaned drivers keep the pipe open. So there the tree
 *   kill goes first and execa's timeout is demoted to a fallback for taskkill being unavailable.
 */
const PROCESS_TREE_KILL_GRACE_MS = 250;

/**
 * Windows only: how far behind the tree kill execa's timeout sits. Generous because it is a
 * fallback, not the expected bound — it only matters if spawning taskkill fails outright, and
 * leaving room for a process spawn on a loaded runner costs nothing when taskkill works.
 */
const WINDOWS_TIMEOUT_FALLBACK_MS = 1_000;

function timedSpawnOptions(timeoutMs: number): TimedSpawnOptions {
  if (process.platform === "win32") {
    // No `detached` here: on Windows it means DETACHED_PROCESS (a console-less child), which buys
    // nothing because taskkill walks parent PIDs rather than process groups.
    return { timeout: timeoutMs + WINDOWS_TIMEOUT_FALLBACK_MS };
  }
  // `detached` puts git in its own process group so the backstop below can reach the diff drivers
  // it spawned. Only on the timed path, so untimed callers keep the default group.
  return { timeout: timeoutMs, detached: true } as const;
}

function scheduleProcessTreeKill(subprocess: { pid?: number }, timeoutMs: number): NodeJS.Timeout {
  const delayMs = process.platform === "win32" ? timeoutMs : timeoutMs + PROCESS_TREE_KILL_GRACE_MS;
  const backstop = setTimeout(() => {
    const { pid } = subprocess;
    if (pid === undefined) return;
    killProcessTree(pid);
  }, delayMs);
  // Never let the backstop hold the process open on its own.
  backstop.unref();
  return backstop;
}

export type ProcessTreeKillPlan =
  | { kind: "signal-group"; pid: number }
  | { kind: "spawn"; command: string; args: string[] };

/**
 * Exported for the routing test: the timing tests can only exercise the host they run on, so this
 * is the one place a POSIX machine can check that the Windows leg still exists.
 */
export function planProcessTreeKill(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): ProcessTreeKillPlan {
  if (platform === "win32") {
    return { kind: "spawn", command: "taskkill", args: ["/pid", String(pid), "/t", "/f"] };
  }
  return { kind: "signal-group", pid };
}

function killProcessTree(pid: number): void {
  const plan = planProcessTreeKill(pid);
  if (plan.kind === "signal-group") {
    try {
      process.kill(-plan.pid, "SIGKILL");
    } catch {
      // Group already gone. Nothing left to bound.
    }
    return;
  }

  // Fire and forget: the caller's await settles on its own once the tree dies and the pipes close,
  // so nothing here needs the result. `reject: false` plus the catch keeps a missing taskkill from
  // surfacing as an unhandled rejection on a path whose whole job is to fail quietly.
  const killer = execa(plan.command, plan.args, {
    reject: false,
    stdout: "ignore",
    stderr: "ignore",
  });
  killer.unref();
  void killer.catch(() => {});
}

/**
 * Check if we're in a git repo
 */
export async function isGitRepo(): Promise<boolean> {
  try {
    await execa("git", ["rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if there are any commits
 */
export async function hasCommits(): Promise<boolean> {
  try {
    await execa("git", ["rev-parse", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

const DOC_EXTENSIONS = new Set([".md", ".txt", ".rst", ".adoc"]);
const DOC_BASENAME_PATTERNS = [
  /^LICENSE/i,
  /^CHANGELOG/i,
  /^CONTRIBUTING/i,
  /^README/i,
  /^CODE_OF_CONDUCT/i,
  /^AUTHORS/i,
  /^COPYING/i,
  /^PATENTS/i,
  /^SECURITY/i,
  /^PRIVACY/i,
  /^FAQ/i,
  /^TODO/i,
];

export function isDocFile(path: string): boolean {
  const base = basename(path);
  const extension = extname(base).toLowerCase();
  if (DOC_EXTENSIONS.has(extension)) return true;
  if (extension) return false;
  return DOC_BASENAME_PATTERNS.some((pattern) => pattern.test(base));
}

export function isDocOnlyDiff(diff: DiffResult): boolean {
  return (
    diff.files.length > 0 &&
    diff.files.every(
      (file) => isDocFile(file.path) && (file.status !== "renamed" || isDocFile(file.oldPath)),
    )
  );
}
