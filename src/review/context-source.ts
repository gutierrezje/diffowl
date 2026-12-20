import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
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
  index?: string | undefined;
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
  target: { kind: "staged"; index?: string | undefined } | { kind: "commit"; sha: string },
): GitIndexContextSource | GitCommitContextSource {
  const treeish = target.kind === "staged" ? ":" : `${target.sha}:`;
  const pinned =
    target.kind === "staged" && target.index !== undefined
      ? new Map(Array.from(gitFileEntries(target.index), (entry) => [entry.path, entry]))
      : undefined;
  const fileModes = async (paths: readonly string[]) => {
    if (!pinned) return readGitFileModes(root, target, paths);
    const modes = new Map<string, string>();
    for (const path of paths) {
      const entry = pinned.get(path);
      if (entry) modes.set(path, entry.mode);
    }
    return modes;
  };
  const read = async (path: string, maxBytes: number): Promise<ContextSourceRead> => {
    const object = pinned ? pinned.get(path)?.oid : `${treeish}${path}`;
    if (!object)
      return { status: "skipped", reason: "Git object unavailable in the staged snapshot" };
    try {
      const { stdout: sizeOutput } = await execa("git", ["cat-file", "-s", object], {
        cwd: root,
      });
      const size = Number(sizeOutput.trim());
      if (Number.isFinite(size) && size > maxBytes) return tooLarge(size, maxBytes);

      const { stdout } = await execa("git", ["cat-file", "blob", object], {
        cwd: root,
        maxBuffer: maxBytes,
        stripFinalNewline: false,
      });
      return { status: "loaded", content: stdout };
    } catch (err) {
      return { status: "skipped", reason: formatReadError(err) };
    }
  };

  if (target.kind === "staged") {
    return {
      kind: "git-index",
      index: target.index,
      read,
      fileModes,
      readModules(entries, maxBytes, signal) {
        return readGitModules(root, entries, maxBytes, signal);
      },
      async listModules(signal) {
        return parseModuleList(
          target.index ?? (await readGitEntries(root, null, { signal })),
          signal,
        );
      },
    };
  }

  return {
    kind: "git-commit",
    sha: target.sha,
    read,
    fileModes,
    readModules(entries, maxBytes, signal) {
      return readGitModules(root, entries, maxBytes, signal);
    },
    async listModules(signal) {
      return parseModuleList(await readGitEntries(root, target.sha, { signal }), signal);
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

/** NUL-delimited ls-tree or stage-zero ls-files entries. Ignore unmerged index stages. */
export function* gitFileEntries(listing: string) {
  for (const entry of listing.split("\0")) {
    const match = /^(\d{6}) (?:(?:blob|commit) )?([0-9a-f]{40}|[0-9a-f]{64})(?: 0)?\t(.+)$/s.exec(
      entry,
    );
    if (match) yield { mode: match[1]!, oid: match[2]!, path: match[3]! };
  }
}

export async function readGitEntries(
  root: string,
  commit: string | null,
  options: { signal?: AbortSignal | undefined; env?: NodeJS.ProcessEnv } = {},
) {
  const args =
    commit === null
      ? ["--no-literal-pathspecs", "ls-files", "-s", "-z", "--cached", "--full-name", "--", ":/"]
      : ["ls-tree", "-r", "-z", "--full-tree", commit, "--"];
  const { stdout } = await execa("git", args, {
    ...gitListOptions(root, options.signal),
    ...(options.env && { env: options.env }),
  });
  return stdout;
}

function parseModuleList(listing: string, signal?: AbortSignal) {
  const modules = new Map<string, string>();
  for (const entry of gitFileEntries(listing)) {
    signal?.throwIfAborted();
    const path = toPosixGitPath(entry.path);
    if (entry.mode !== "160000" && isTsModulePath(path)) modules.set(path, entry.oid);
  }
  return modules;
}

export async function* readGitModules(
  root: string,
  entries: ReadonlyMap<string, string>,
  maxBytes: number,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): AsyncIterable<ContextSourceModuleRead> {
  if (entries.size === 0) return;
  signal.throwIfAborted();

  const subprocess = execa("git", ["cat-file", "--batch"], {
    cwd: root,
    ...(env && { env }),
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
