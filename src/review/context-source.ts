import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { z } from "zod";
import { GIT_OBJECT_ID, isTsModulePath } from "./ast/module-bindings.js";

const GitExitErrorSchema = z.object({
  exitCode: z.unknown(),
});

type GitListOptions = {
  cwd: string;
  stripFinalNewline: false;
  cancelSignal?: AbortSignal;
};

export type ContextSourceRead =
  | { status: "loaded"; content: string }
  | { status: "skipped"; reason: string };

export type ContextSourceModuleRead = { path: string } & ContextSourceRead;

interface ContextSourceBase {
  read(path: string, maxBytes: number): Promise<ContextSourceRead>;
  /** Only regular files are candidates. Metadata checks also see symlink names, never their targets. */
  readCandidates?(
    select: (paths: Iterable<string>, hasPath: (path: string) => boolean) => string[],
    maxBytes: number,
    signal: AbortSignal,
  ): AsyncIterable<ContextSourceModuleRead>;
  fileModes?(paths: readonly string[]): Promise<ReadonlyMap<string, string>>;
  readModules(
    entries: ReadonlyMap<string, string>,
    maxBytes: number,
    signal: AbortSignal,
  ): AsyncIterable<ContextSourceModuleRead>;
  listModules(signal?: AbortSignal): Promise<ReadonlyMap<string, string>>;
}

export interface GitIndexContextSource extends ContextSourceBase {
  kind: "git-index";
}

export interface GitCommitContextSource extends ContextSourceBase {
  kind: "git-commit";
  sha: string;
}

export interface WorktreeContextSource extends ContextSourceBase {
  kind: "worktree";
}

export type ReviewContextSource =
  | GitIndexContextSource
  | GitCommitContextSource
  | WorktreeContextSource;

export function createFilesystemContextSource(root: string): WorktreeContextSource {
  return {
    kind: "worktree",
    async read(path, maxBytes) {
      try {
        const absolutePath = join(root, path);
        const info = await stat(absolutePath);
        if (!info.isFile()) return { status: "skipped", reason: "not a regular file" };
        if (info.size > maxBytes) return tooLarge(info.size, maxBytes);
        return { status: "loaded", content: await readFile(absolutePath, "utf-8") };
      } catch (err) {
        return { status: "skipped", reason: formatReadError(err) };
      }
    },
    async *readModules(entries, maxBytes, signal) {
      for (const [path] of entries) {
        signal.throwIfAborted();
        const result = await this.read(path, maxBytes);
        signal.throwIfAborted();
        yield { path, ...result };
      }
    },
    async listModules(signal) {
      const paths = await listTrackedPaths(root, signal);
      const modules = new Map<string, string>();
      for (const path of paths) {
        signal?.throwIfAborted();
        if (!isTsModulePath(path)) continue;
        try {
          const content = await readFile(join(root, path));
          modules.set(path, gitBlobOid(content));
        } catch {
          signal?.throwIfAborted();
          continue;
        }
      }
      return modules;
    },
  };
}

export function createGitContextSource(
  root: string,
  target: { kind: "staged" } | { kind: "commit"; sha: string },
): GitIndexContextSource | GitCommitContextSource {
  const treeish = target.kind === "staged" ? ":" : `${target.sha}:`;
  const fileModes = (paths: readonly string[]) => readGitFileModes(root, target, paths);
  const read = async (path: string, maxBytes: number): Promise<ContextSourceRead> => {
    const object = `${treeish}${path}`;
    try {
      const { stdout: sizeOutput } = await execa("git", ["cat-file", "-s", object], {
        cwd: root,
      });
      const size = Number(sizeOutput.trim());
      if (Number.isFinite(size) && size > maxBytes) return tooLarge(size, maxBytes);

      const { stdout } = await execa("git", ["show", object], {
        cwd: root,
        maxBuffer: maxBytes,
        stripFinalNewline: false,
      });
      return { status: "loaded", content: stdout };
    } catch (err) {
      return { status: "skipped", reason: formatReadError(err) };
    }
  };

  return {
    ...(target.kind === "staged"
      ? { kind: "git-index" as const }
      : { kind: "git-commit" as const, sha: target.sha }),
    read,
    async *readCandidates(select, maxBytes, signal) {
      const links = new Set<string>();
      const files = await listGitBlobs(
        root,
        target,
        (path, mode) => {
          if (mode !== "120000") return true;
          links.add(path);
          return false;
        },
        signal,
      );
      const paths = select(files.keys(), (path) => files.has(path) || links.has(path));
      if (!paths.length) return;
      // --batch streams the full blob even when the consumer skips it. Check
      // sizes first so a generated sibling cannot exhaust the search budget.
      const { stdout } = await execa("git", ["cat-file", "--batch-check=%(objectsize)"], {
        cwd: root,
        input: paths.map((path) => files.get(path)).join("\n") + "\n",
        cancelSignal: signal,
      });
      const sizes = stdout.split("\n").map(Number);
      const entries = new Map<string, string>();
      for (const [index, path] of paths.entries()) {
        if (sizes[index]! <= maxBytes) entries.set(path, files.get(path)!);
      }
      yield* readGitModules(root, entries, maxBytes, signal);
    },
    fileModes,
    readModules(entries, maxBytes, signal) {
      return readGitModules(root, entries, maxBytes, signal);
    },
    listModules(signal) {
      return listGitBlobs(root, target, isTsModulePath, signal);
    },
  };
}

async function readGitFileModes(
  root: string,
  target: { kind: "staged" } | { kind: "commit"; sha: string },
  paths: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const modes = new Map<string, string>();
  const readBatch = async (batch: string[]) => {
    if (batch.length === 0) return;
    const args =
      target.kind === "staged"
        ? ["ls-files", "--stage", "--full-name", "-z"]
        : ["ls-tree", "--full-tree", "-z", target.sha];
    try {
      const { stdout } = await execa(
        "git",
        ["--no-literal-pathspecs", ...args, "--", ...batch.map((path) => `:(top,literal)${path}`)],
        { cwd: root, stripFinalNewline: false, maxBuffer: 2 * 1024 * 1024, timeout: 10_000 },
      );
      const requested = new Set(batch);
      const pattern =
        target.kind === "staged"
          ? /^(\d{6}) [0-9a-f]+ 0\t(.*)$/s
          : /^(\d{6}) (?:blob|tree|commit) [0-9a-f]+\t(.*)$/s;
      for (const entry of stdout.split("\0")) {
        const match = entry.match(pattern);
        if (match && requested.has(match[2]!)) modes.set(match[2]!, match[1]!);
      }
    } catch {
      // An unavailable batch must not prevent review of other paths.
    }
  };

  let batch: string[] = [];
  let bytes = 0;
  for (const path of new Set(paths)) {
    const pathBytes = Buffer.byteLength(path) + 16;
    if (pathBytes > 12_000) continue;
    // Keep both process count and command-line length bounded, including on Windows.
    if (batch.length >= 100 || bytes + pathBytes > 12_000) {
      await readBatch(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(path);
    bytes += pathBytes;
  }
  await readBatch(batch);
  return modes;
}

function tooLarge(size: number, maxBytes: number): ContextSourceRead {
  return {
    status: "skipped",
    reason: `file too large for context (${formatBytes(size)} > ${formatBytes(maxBytes)})`,
  };
}

function formatReadError<Failure>(err: Failure): string {
  const parsed = GitExitErrorSchema.safeParse(err);
  if (parsed.success) return `Git object unavailable (exit code ${parsed.data.exitCode})`;
  return err instanceof Error ? err.message : String(err);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

function gitListOptions(root: string, signal?: AbortSignal): GitListOptions {
  const options: GitListOptions = {
    cwd: root,
    stripFinalNewline: false,
  };
  if (signal) options.cancelSignal = signal;
  return options;
}

async function listTrackedPaths(root: string, signal?: AbortSignal): Promise<string[]> {
  const { stdout } = await execa(
    "git",
    ["ls-files", "-z", "--cached", "--"],
    gitListOptions(root, signal),
  );
  return stdout.split("\0").filter(Boolean).map(toPosixGitPath);
}

async function listGitBlobs(
  root: string,
  target: { kind: "staged" } | { kind: "commit"; sha: string },
  include: (path: string, mode: string) => boolean,
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, string>> {
  const args =
    target.kind === "staged"
      ? ["--no-literal-pathspecs", "ls-files", "-s", "-z", "--cached", "--full-name", "--", ":/"]
      : ["ls-tree", "-r", "-z", "--full-tree", target.sha, "--"];
  const pattern =
    target.kind === "staged"
      ? /^(100644|100755|120000) (\S+) 0\t(.*)$/s
      : /^(100644|100755|120000) blob (\S+)\t(.*)$/s;
  const { stdout } = await execa("git", args, gitListOptions(root, signal));
  const modules = new Map<string, string>();
  for (const entry of stdout.split("\0")) {
    signal?.throwIfAborted();
    const match = entry.match(pattern);
    if (!match || !GIT_OBJECT_ID.test(match[2]!)) continue;
    const path = match[3]!;
    if (include(path, match[1]!)) modules.set(path, match[2]!);
  }
  return modules;
}

async function* readGitModules(
  root: string,
  entries: ReadonlyMap<string, string>,
  maxBytes: number,
  signal: AbortSignal,
): AsyncIterable<ContextSourceModuleRead> {
  if (entries.size === 0) return;
  signal.throwIfAborted();

  const subprocess = execa("git", ["cat-file", "--batch"], {
    cwd: root,
    buffer: false,
    stripFinalNewline: false,
    cancelSignal: signal,
    input: [...entries.values()].map((oid) => `${oid}\n`).join(""),
  });
  void subprocess.catch(() => {});
  const stdout = subprocess.stdout;
  if (!stdout) throw new Error("Git bulk object reader did not expose stdout.");
  const reader = new GitBatchReader(stdout);

  try {
    for (const [path] of entries) {
      signal.throwIfAborted();
      const header = await reader.readLine();
      if (header === undefined) throw new Error("Git bulk object reader ended unexpectedly.");
      const fields = header.split(" ");
      const expectedOid = entries.get(path);
      const returnedOid = fields[0];
      if (returnedOid !== expectedOid) {
        throw new Error(
          `Git bulk object oid mismatch: expected ${expectedOid}, got ${returnedOid}.`,
        );
      }
      if (fields[1] === "missing") {
        if (fields.length !== 2) throw new Error(`Invalid Git bulk object header: ${header}`);
        yield { path, status: "skipped", reason: "Git object unavailable (missing blob)" };
        continue;
      }

      if (fields.length !== 3 || fields[1] !== "blob") {
        throw new Error(`Invalid Git bulk object header: ${header}`);
      }
      const size = Number(fields[2]);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error(`Invalid Git bulk object header: ${header}`);
      }
      if (size > maxBytes) {
        await reader.readBytes(size, false);
        if ((await reader.readBytes(1))[0] !== 10)
          throw new Error("Git bulk object reader missing blob delimiter.");
        yield { path, ...tooLarge(size, maxBytes) };
        continue;
      }

      const content = await reader.readBytes(size);
      if ((await reader.readBytes(1))[0] !== 10)
        throw new Error("Git bulk object reader missing blob delimiter.");
      yield { path, status: "loaded", content: content.toString("utf8") };
    }
    await subprocess;
  } finally {
    stdout.destroy();
    if (subprocess.exitCode === null && subprocess.signalCode === null) subprocess.kill();
    await subprocess.catch(() => undefined);
  }
}

class GitBatchReader {
  private buffered = Buffer.alloc(0);
  private readonly iterator: AsyncIterator<Uint8Array>;

  constructor(stream: AsyncIterable<Uint8Array>) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  async readLine(): Promise<string | undefined> {
    while (true) {
      const end = this.buffered.indexOf(10);
      if (end !== -1) {
        const line = this.buffered.subarray(0, end).toString("utf8");
        this.buffered = this.buffered.subarray(end + 1);
        return line;
      }
      if (!(await this.fill())) return undefined;
    }
  }

  async readBytes(length: number, collect = true): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let remaining = length;
    while (remaining > 0) {
      if (this.buffered.length === 0 && !(await this.fill())) {
        throw new Error("Git bulk object reader ended during blob content.");
      }
      const size = Math.min(remaining, this.buffered.length);
      if (collect) chunks.push(this.buffered.subarray(0, size));
      this.buffered = this.buffered.subarray(size);
      remaining -= size;
    }
    return collect ? Buffer.concat(chunks, length) : Buffer.alloc(0);
  }

  private async fill(): Promise<boolean> {
    const next = await this.iterator.next();
    if (next.done) return false;
    const chunk = Buffer.from(next.value);
    this.buffered = this.buffered.length === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
    return true;
  }
}

export function toPosixGitPath(path: string): string {
  return path.replaceAll("\\", "/");
}

function gitBlobOid(content: Uint8Array): string {
  const header = Buffer.from(`blob ${content.byteLength}\0`);
  return createHash("sha1").update(header).update(content).digest("hex");
}
