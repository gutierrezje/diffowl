import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { z } from "zod";
import { isTsModulePath } from "./ast/module-bindings.js";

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
  /** Up to `maxBytes` from the start of a file of any size, or undefined if it cannot be read. */
  readStart(path: string, maxBytes: number): Promise<Uint8Array | undefined>;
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
  pinned?: { indexFile: string; stagedDiffId: string };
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
    async readStart(path, maxBytes) {
      try {
        const absolutePath = join(root, path);
        // Opening a named pipe would wait for a writer.
        if (!(await stat(absolutePath)).isFile()) return undefined;
        const file = await open(absolutePath);
        try {
          const { buffer, bytesRead } = await file.read(Buffer.alloc(maxBytes), 0, maxBytes, 0);
          return buffer.subarray(0, bytesRead);
        } finally {
          await file.close();
        }
      } catch {
        return undefined;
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
  target:
    | { kind: "staged"; pinned?: GitIndexContextSource["pinned"] }
    | { kind: "commit"; sha: string },
): GitIndexContextSource | GitCommitContextSource {
  // Consume the stage selector explicitly so a path like 0:example.ts stays literal.
  const treeish = target.kind === "staged" ? ":0:" : `${target.sha}:`;
  const env =
    target.kind === "staged" && target.pinned ? { GIT_INDEX_FILE: target.pinned.indexFile } : {};
  const commit = target.kind === "commit" ? target.sha : null;
  const fileModes = (paths: readonly string[]) => readGitFileModes(root, target, paths, env);
  const read = async (path: string, maxBytes: number): Promise<ContextSourceRead> => {
    const object = `${treeish}${path}`;
    try {
      const { stdout: sizeOutput } = await execa("git", ["cat-file", "-s", object], {
        cwd: root,
        env,
      });
      const size = Number(sizeOutput.trim());
      if (Number.isFinite(size) && size > maxBytes) return tooLarge(size, maxBytes);

      const { stdout } = await execa("git", ["cat-file", "blob", object], {
        cwd: root,
        env,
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
      ? { kind: "git-index" as const, ...(target.pinned && { pinned: target.pinned }) }
      : { kind: "git-commit" as const, sha: target.sha }),
    read,
    async readStart(path, maxBytes) {
      const result = await execa("git", ["cat-file", "blob", `${treeish}${path}`], {
        cwd: root,
        env,
        encoding: "buffer",
        maxBuffer: maxBytes,
        stripFinalNewline: false,
        reject: false,
      });
      // Reaching the limit stops Git and keeps the bytes read so far.
      return result.failed && !result.isMaxBuffer ? undefined : result.stdout;
    },
    async *readCandidates(select, maxBytes, signal) {
      const links = new Set<string>();
      const files = new Map<string, string>();
      for await (const { path, mode, oid } of gitFileEntries(root, commit, { signal, env })) {
        if (mode === "120000") links.add(path);
        if (mode === "100644" || mode === "100755") files.set(path, oid);
      }
      const paths = select(files.keys(), (path) => files.has(path) || links.has(path));
      const entries = new Map<string, string>();
      for (const path of paths) {
        const oid = files.get(path);
        if (oid) entries.set(path, oid);
      }
      const ordered = inPathOrder<ContextSourceRead>(entries.keys());
      for await (const { paths, ...result } of readGitBlobs(root, entries, maxBytes, signal, {
        env,
        textOnly: true,
      })) {
        for (const [path, read] of ordered(paths, result)) yield { path, ...read };
      }
    },
    fileModes,
    async *readModules(entries, maxBytes, signal) {
      for await (const { paths, ...result } of readGitBlobs(root, entries, maxBytes, signal, {
        env,
      })) {
        for (const path of paths) yield { path, ...result };
      }
    },
    async listModules(signal) {
      return parseModuleList(gitFileEntries(root, commit, { signal, env }));
    },
  };
}

async function readGitFileModes(
  root: string,
  target: { kind: "staged" } | { kind: "commit"; sha: string },
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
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
        { cwd: root, env, stripFinalNewline: false, maxBuffer: 2 * 1024 * 1024, timeout: 10_000 },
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
  return stdout.split("\0").filter(Boolean);
}

type GitReadOptions = { signal?: AbortSignal | undefined; env?: NodeJS.ProcessEnv };

function openGitReader(root: string, args: string[], options: GitReadOptions, input?: string) {
  const subprocess = execa("git", args, {
    ...gitListOptions(root, options.signal),
    ...(options.env && { env: options.env }),
    ...(input && { input }),
    buffer: false,
  });
  // A bounded search can stop consuming output before Git finishes writing it.
  void subprocess.catch(() => {});
  const stdout = subprocess.stdout;
  if (!stdout) throw new Error("Git object reader did not expose stdout.");
  return {
    reader: new GitBatchReader(stdout),
    subprocess,
    async close() {
      stdout.destroy();
      if (subprocess.exitCode === null && subprocess.signalCode === null) subprocess.kill();
      await subprocess.catch(() => undefined);
    },
  };
}

async function* gitRecords(root: string, commit: string | null, options: GitReadOptions) {
  const args =
    commit === null
      ? ["--no-literal-pathspecs", "ls-files", "-s", "-z", "--cached", "--full-name", "--", ":/"]
      : ["ls-tree", "-r", "-z", "--full-tree", commit, "--"];
  const git = openGitReader(root, args, options);
  try {
    for (;;) {
      options.signal?.throwIfAborted();
      const record = await git.reader.readUntil(0);
      if (record === undefined) break;
      yield record;
    }
    await git.subprocess;
  } finally {
    await git.close();
  }
}

export async function indexDigest(root: string, options: GitReadOptions) {
  const hash = createHash("sha256");
  for await (const record of gitRecords(root, null, options)) hash.update(record).update("\0");
  return hash.digest("hex");
}

/** NUL-delimited ls-tree or stage-zero ls-files entries. Ignore unmerged index stages. */
export async function* gitFileEntries(
  root: string,
  commit: string | null,
  options: GitReadOptions,
) {
  for await (const record of gitRecords(root, commit, options)) {
    if (!isUtf8(record)) continue;
    const match = /^(\d{6}) (?:(?:blob|commit) )?([0-9a-f]{40}|[0-9a-f]{64})(?: 0)?\t(.+)$/s.exec(
      record.toString("utf8"),
    );
    if (match) yield { mode: match[1]!, oid: match[2]!, path: match[3]! };
  }
}

async function parseModuleList(listing: ReturnType<typeof gitFileEntries>) {
  const modules = new Map<string, string>();
  // Git already uses "/" as the separator. A backslash is a literal filename character.
  for await (const { mode, path, oid } of listing) {
    if (mode !== "160000" && isTsModulePath(path)) modules.set(path, oid);
  }
  return modules;
}

// Git reads shared blobs once. Restore the caller's path priority as each
// group arrives, retaining results only for aliases that occur later.
export function inPathOrder<T>(paths: Iterator<string>) {
  const pending = new Map<string, T>();
  let next = paths.next();
  return function* (aliases: string[], value: T) {
    for (const path of aliases) pending.set(path, value);
    while (!next.done && pending.has(next.value)) {
      const path = next.value;
      yield [path, pending.get(path)!] as const;
      pending.delete(path);
      next = paths.next();
    }
  };
}

// Check sizes before asking Git for contents. Paths sharing an object cost
// one read and count once toward the caller’s byte budget.
export async function* readGitBlobs(
  root: string,
  entries: ReadonlyMap<string, string>,
  maxBytes: number,
  signal: AbortSignal,
  options: {
    env?: NodeJS.ProcessEnv;
    textOnly?: boolean;
    maxTotalBytes?: number;
    sizes?: Map<string, number | null>;
  } = {},
): AsyncIterable<{ paths: string[] } & ContextSourceRead> {
  if (!entries.size) return;
  signal.throwIfAborted();
  const pathsByOid = new Map<string, string[]>();
  for (const [path, oid] of entries) {
    const paths = pathsByOid.get(oid);
    if (paths) paths.push(path);
    else pathsByOid.set(oid, [path]);
  }
  const sizes = options.sizes ?? new Map<string, number | null>();
  const batch = (flag: "--batch-check" | "--batch", oids: Iterable<string>) =>
    openGitReader(root, ["cat-file", flag], { signal, ...options }, [...oids].join("\n") + "\n");
  const unknown = [...pathsByOid.keys()].filter((oid) => !sizes.has(oid));
  if (unknown.length) {
    const check = batch("--batch-check", unknown);
    try {
      for (const oid of unknown) {
        signal.throwIfAborted();
        sizes.set(oid, await check.reader.blobSize(oid));
      }
      await check.subprocess;
    } finally {
      await check.close();
    }
  }

  let remaining = options.maxTotalBytes ?? Infinity;
  const selected = new Set<string>();
  for (const oid of pathsByOid.keys()) {
    const size = sizes.get(oid);
    if (size == null || size > maxBytes || size > remaining) continue;
    selected.add(oid);
    remaining -= size;
  }
  const git = selected.size ? batch("--batch", selected) : undefined;
  try {
    for (const [oid, paths] of pathsByOid) {
      signal.throwIfAborted();
      const size = sizes.get(oid);
      if (size == null) {
        yield { paths, status: "skipped", reason: "Git object unavailable (missing blob)" };
      } else if (size > maxBytes) {
        yield { paths, ...tooLarge(size, maxBytes) };
      } else if (!git || !selected.has(oid)) {
        yield { paths, status: "skipped", reason: "Git blob exceeds the remaining byte budget" };
      } else {
        const { reader } = git;
        if ((await reader.blobSize(oid)) !== size) throw new Error("Git blob size changed.");
        const content = await reader.readBytes(size);
        if ((await reader.readBytes(1))[0] !== 10)
          throw new Error("Git bulk object reader missing blob delimiter.");
        if (options.textOnly && (!isUtf8(content) || content.includes(0))) {
          yield { paths, status: "skipped", reason: "Not UTF-8 source text" };
        } else {
          yield { paths, status: "loaded", content: content.toString("utf8") };
        }
      }
    }
    await git?.subprocess;
  } finally {
    await git?.close();
  }
}

class GitBatchReader {
  private buffered = Buffer.alloc(0);
  private readonly iterator: AsyncIterator<Uint8Array>;

  constructor(stream: AsyncIterable<Uint8Array>) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  async readUntil(delimiter: number): Promise<Buffer | undefined> {
    while (true) {
      const end = this.buffered.indexOf(delimiter);
      // Bound even a single path in a tree that cannot be checked out.
      if ((end < 0 ? this.buffered.length : end) > 64 * 1024)
        throw new Error("Git record exceeds 64 KiB.");
      if (end !== -1) {
        const line = this.buffered.subarray(0, end);
        this.buffered = this.buffered.subarray(end + 1);
        return line;
      }
      if (!(await this.fill())) {
        if (this.buffered.length) throw new Error("Git output ended mid-record.");
        return undefined;
      }
    }
  }

  async blobSize(oid: string): Promise<number | null> {
    const header = (await this.readUntil(10))?.toString("utf8");
    if (header === undefined) throw new Error("Git bulk object reader ended unexpectedly.");
    if (header === `${oid} missing`) return null;
    const fields = header.split(" ");
    const size = Number(fields[2]);
    if (
      fields.length !== 3 ||
      fields[0] !== oid ||
      fields[1] !== "blob" ||
      !/^\d+$/.test(fields[2]!) ||
      !Number.isSafeInteger(size)
    )
      throw new Error(`Invalid Git bulk object header: ${header}`);
    return size;
  }

  async readBytes(length: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let remaining = length;
    while (remaining > 0) {
      if (this.buffered.length === 0 && !(await this.fill())) {
        throw new Error("Git bulk object reader ended during blob content.");
      }
      const size = Math.min(remaining, this.buffered.length);
      chunks.push(this.buffered.subarray(0, size));
      this.buffered = this.buffered.subarray(size);
      remaining -= size;
    }
    return Buffer.concat(chunks, length);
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
