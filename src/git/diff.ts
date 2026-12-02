import { execa } from "execa";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, extname, join } from "node:path";
import { z } from "zod";

export interface DiffResult {
  files: DiffFile[];
  raw: string;
  summary: string;
  diagnostics?: string[];
}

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

interface DiffFileBase {
  path: string;
  additions: number;
  deletions: number;
}

export type DiffFile =
  | (DiffFileBase & { status: "added" | "modified" | "deleted" })
  | (DiffFileBase & { status: "renamed"; oldPath: string });

type DiffFileDraft = DiffFileBase & {
  sourcePath: string;
  status: DiffFile["status"];
};

interface GitDiffSpawnOptions {
  maxBuffer: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  detached?: boolean;
}

interface TimedSpawnOptions {
  timeout: number;
  detached?: boolean;
}

const MAX_DIFF_OUTPUT_BYTES = 2 * 1024 * 1024;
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

export async function getCommitComparison(ref: string, cwd?: string): Promise<CommitComparison> {
  const headCommit = await resolveCommitRef(ref, cwd);
  const [baseCommit = null, ...otherParents] = await resolveParents(headCommit, cwd);
  const secondParent = otherParents.length === 1 ? otherParents[0] : undefined;
  if (baseCommit !== null && secondParent !== undefined) {
    const raw = await withScratchObjectStore(cwd, async (env) => {
      const { tree } = await resolveAutoMerge(baseCommit, secondParent, cwd, env);
      return collectGitDiff(["diff", "--stat", "--patch", tree, headCommit], cwd, { env });
    });
    return { baseCommit, headCommit, diff: parseDiff(raw.stdout, raw.diagnostics), scope: "merge" };
  }
  const command: [string, ...string[]] = baseCommit
    ? ["diff", "--stat", "--patch", baseCommit, headCommit]
    : ["show", "--format=", "--root", "--stat", "--patch", headCommit];
  const raw = await collectGitDiff(command, cwd);

  return {
    baseCommit,
    headCommit,
    diff: parseDiff(raw.stdout, raw.diagnostics),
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

export async function getBranchDiff(baseRef?: string, cwd?: string): Promise<BranchDiffResult> {
  const selectedBaseRef = baseRef ?? (await resolveDefaultBranchRef(cwd));
  const baseCommit = await resolveCommitRef(selectedBaseRef, cwd);
  const headCommit = await resolveCommitRef("HEAD", cwd);
  const { stdout } = await execa("git", ["merge-base", baseCommit, headCommit], cwd ? { cwd } : {});
  const mergeBaseCommit = stdout.trim();
  const raw = await collectGitDiff(
    ["diff", "--stat", "--patch", `${mergeBaseCommit}..${headCommit}`],
    cwd,
  );

  return {
    baseRef: selectedBaseRef,
    baseCommit,
    mergeBaseCommit,
    headCommit,
    diff: parseDiff(raw.stdout, raw.diagnostics),
  };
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

async function resolveParents(commit: string, cwd?: string): Promise<string[]> {
  const { stdout } = await execa(
    "git",
    ["rev-list", "--parents", "-n", "1", commit],
    cwd ? { cwd } : {},
  );
  return stdout.trim().split(/\s+/).slice(1);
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

/**
 * Get the diff for staged changes
 */
export async function getStagedDiff(
  cwd?: string,
  options: StagedDiffOptions = {},
): Promise<DiffResult> {
  const raw = await collectGitDiff(
    ["diff", "--staged", "--stat", "--patch"],
    cwd,
    options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
  );
  return parseDiff(raw.stdout, raw.diagnostics);
}

/**
 * Runs a `git diff` or `git show` command in the one output shape `parseDiff` reads. User settings
 * can change that shape: prefix settings rewrite the `a/` and `b/` paths, an external driver
 * replaces the patch, and forced color adds ANSI escapes even when stdout is a pipe. Textconv
 * stays enabled on purpose, so reviews see the same text the repository's diff drivers produce.
 */
async function collectGitDiff(
  [subcommand, ...options]: [string, ...string[]],
  cwd?: string,
  { timeoutMs, env }: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; diagnostics: string[] }> {
  const args = [
    "-c",
    "diff.noprefix=false",
    "-c",
    "diff.mnemonicprefix=false",
    subcommand,
    "--no-ext-diff",
    "--no-color",
    ...options,
  ];
  const spawnOptions: GitDiffSpawnOptions = { maxBuffer: MAX_DIFF_OUTPUT_BYTES };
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
    return { stdout, diagnostics: [] };
  } catch (err) {
    const maxBufferError = MaxBufferErrorSchema.safeParse(err);
    if (maxBufferError.success) {
      return {
        stdout: maxBufferError.data.stdout,
        diagnostics: [
          `Git diff output exceeded ${formatBytes(MAX_DIFF_OUTPUT_BYTES)}; review context includes the truncated output captured before the limit.`,
        ],
      };
    }
    throw err;
  } finally {
    if (backstop !== undefined) clearTimeout(backstop);
  }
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

export function parseDiff(raw: string, diagnostics: string[] = []): DiffResult {
  const drafts: DiffFileDraft[] = [];
  const lines = raw.split(/\r?\n/).map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  let combinedParentCount: number | undefined;

  for (const line of lines) {
    // Parse diff --git a/path b/path
    const gitDiffPaths = parseGitDiffLine(line);
    if (gitDiffPaths) {
      combinedParentCount = undefined;
      drafts.push({
        sourcePath: gitDiffPaths.pathA,
        path: gitDiffPaths.pathB,
        status: "modified",
        additions: 0,
        deletions: 0,
      });
      continue;
    }

    // Parse diff --cc path / diff --combined path
    const combinedPath = parseCombinedDiffLine(line);
    if (combinedPath) {
      combinedParentCount = undefined;
      drafts.push({
        sourcePath: combinedPath,
        path: combinedPath,
        status: "modified",
        additions: 0,
        deletions: 0,
      });
      continue;
    }

    const combinedHunk = line.match(/^(@{3,}) /);
    if (combinedHunk) {
      combinedParentCount = combinedHunk[1]!.length - 1;
      continue;
    }

    const lastFile = drafts[drafts.length - 1];
    if (lastFile) {
      if (line.startsWith("rename to ")) {
        lastFile.path = unescapePath(line.slice("rename to ".length));
        lastFile.status = "renamed";
        continue;
      }

      // Detect new files
      if (line === "--- /dev/null") {
        lastFile.status = "added";
        continue;
      }

      // Detect deleted files
      if (line === "+++ /dev/null") {
        lastFile.status = "deleted";
        continue;
      }

      if (combinedParentCount !== undefined) {
        const prefix = line.slice(0, combinedParentCount);
        if (prefix.length !== combinedParentCount || !/^[ +-]+$/.test(prefix)) continue;
        if (prefix.includes("+")) {
          lastFile.additions++;
        } else if (prefix.includes("-")) {
          lastFile.deletions++;
        }
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        lastFile.additions++;
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        lastFile.deletions++;
      }
    }
  }

  const files = drafts.map(finalizeDiffFile);
  const summary = files
    .map((file) => {
      const path = file.status === "renamed" ? `${file.oldPath} -> ${file.path}` : file.path;
      return `${statusSymbol(file.status)} ${path} (+${file.additions}/-${file.deletions})`;
    })
    .join("\n");

  const result: DiffResult = { files, raw, summary };
  if (diagnostics.length > 0) {
    result.diagnostics = diagnostics;
  }
  return result;
}

function finalizeDiffFile(draft: DiffFileDraft): DiffFile {
  const { sourcePath, path, status, additions, deletions } = draft;
  if (status === "renamed") {
    return { oldPath: sourcePath, path, status, additions, deletions };
  }
  return { path, status, additions, deletions };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

export function parseGitDiffLine(line: string): { pathA: string; pathB: string } | null {
  const cleanLine = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!cleanLine.startsWith("diff --git ")) return null;
  const content = cleanLine.slice("diff --git ".length);

  const paths: string[] = [];
  let i = 0;

  while (i < content.length && paths.length < 2) {
    // Skip whitespace
    while (i < content.length && content[i] === " ") {
      i++;
    }
    if (i >= content.length) break;

    if (content[i] === '"') {
      // Quoted/Escaped path
      i++; // Skip open quote
      const start = i;
      while (i < content.length) {
        if (content[i] === '"') {
          break;
        }
        if (content[i] === "\\" && i + 1 < content.length) {
          i += 2;
        } else {
          i++;
        }
      }
      paths.push(decodeGitQuotedPath(content.slice(start, i)));
      i++; // Skip close quote
    } else {
      // Unquoted path (extends to next space or end of string)
      let start = i;
      while (i < content.length && content[i] !== " ") {
        i++;
      }
      paths.push(content.slice(start, i));
    }
  }

  if (paths.length !== 2) return null;

  let pathA = paths[0] ?? "";
  let pathB = paths[1] ?? "";

  // Robustly handle prefixes: check if both paths start with a prefix character in [abciow] followed by a slash
  // and the prefix characters are different (since standard, mnemonic, etc. prefixes differ).
  const matchA = pathA.match(/^([abciow])\//);
  const matchB = pathB.match(/^([abciow])\//);

  if (matchA && matchB && matchA[1] !== matchB[1]) {
    pathA = pathA.slice(2);
    pathB = pathB.slice(2);
  } else if (pathA.startsWith("a/") && pathB.startsWith("b/")) {
    pathA = pathA.slice(2);
    pathB = pathB.slice(2);
  }

  return { pathA, pathB };
}

export function parseCombinedDiffLine(line: string): string | null {
  const cleanLine = line.endsWith("\r") ? line.slice(0, -1) : line;
  let content = "";
  if (cleanLine.startsWith("diff --cc ")) {
    content = cleanLine.slice("diff --cc ".length);
  } else if (cleanLine.startsWith("diff --combined ")) {
    content = cleanLine.slice("diff --combined ".length);
  } else {
    return null;
  }

  return unescapePath(content);
}

export function unescapePath(content: string): string {
  if (content.startsWith('"') && content.endsWith('"')) {
    return decodeGitQuotedPath(content.slice(1, -1));
  }
  return content;
}

function decodeGitQuotedPath(content: string): string {
  const escapes = new Map([
    ['"', '"'],
    ["\\", "\\"],
    ["a", "\x07"],
    ["b", "\b"],
    ["t", "\t"],
    ["n", "\n"],
    ["v", "\v"],
    ["f", "\f"],
    ["r", "\r"],
  ]);
  let path = "";
  let i = 0;

  while (i < content.length) {
    if (content[i] !== "\\" || i + 1 >= content.length) {
      path += content[i] ?? "";
      i++;
      continue;
    }

    const bytes: number[] = [];
    while (content[i] === "\\" && /^[0-7]{3}/.test(content.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(content.slice(i + 1, i + 4), 8));
      i += 4;
    }
    if (bytes.length > 0) {
      path += Buffer.from(bytes).toString("utf-8");
      continue;
    }

    path += escapes.get(content[i + 1] ?? "") ?? content[i + 1] ?? "";
    i += 2;
  }

  return path;
}

function statusSymbol(status: DiffFile["status"]): string {
  switch (status) {
    case "added":
      return "+";
    case "deleted":
      return "-";
    case "renamed":
      return ">";
    default:
      return "~";
  }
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
  return diff.files.length > 0 && diff.files.every((file) => isDocFile(file.path));
}
