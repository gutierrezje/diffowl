import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { execa } from "execa";
import { z } from "zod";
import type { DiffFile, DiffResult } from "../git/diff.js";
import { getSharedDiffOwlDir } from "../git/state-root.js";
import {
  asBlobOid,
  BlobOidSchema,
  ExportBindingSchema,
  GIT_OBJECT_ID,
  ImportBindingSchema,
  isTsModulePath,
  parseModuleBindings,
  resolveSpecifier,
  type BlobOid,
  type ImportBinding,
  type ModuleBindings,
} from "./ast/module-bindings.js";
import { loadTypescript } from "./ast/load-typescript.js";
import type { ContextSourceModuleRead, ReviewContextSource } from "./context-source.js";
import type {
  ChangedFileContext,
  ReferenceContext,
  ReferenceMatch,
  ReviewContextDegradation,
} from "./context-types.js";
import type { ReviewTarget } from "./target.js";

const MAX_REFERENCE_SNIPPETS_PER_TERM = 8;
const MAX_REFERENCE_TERMS = 8;
const REFERENCE_SNIPPET_RADIUS = 2;
const MAX_REFERENCE_SNIPPET_CHARS = 1_200;
const MAX_REFERENCE_SNIPPET_FILE_BYTES = 256 * 1024;
const MAX_PARSE_FILE_BYTES = 512 * 1024;
const IMPACT_SCHEMA_VERSION = 4;

const BlobCacheRecordSchema = z.object({
  version: z.literal(IMPACT_SCHEMA_VERSION),
  parserVersion: z.string(),
  oid: BlobOidSchema,
  exports: z.array(ExportBindingSchema),
  imports: z.array(ImportBindingSchema),
});
const TreeCacheRecordSchema = z.object({
  version: z.literal(IMPACT_SCHEMA_VERSION),
  key: z.string(),
  files: z.record(z.string(), BlobOidSchema),
});

type ImpactCacheRecord =
  | z.input<typeof BlobCacheRecordSchema>
  | z.input<typeof TreeCacheRecordSchema>;

type ImpactSnapshot = {
  root: string;
  target: ReviewTarget;
  diff: DiffResult;
  source: ReviewContextSource;
};

type ImpactGraph = {
  files: ReadonlyMap<string, BlobOid>;
  bindings: ReadonlyMap<BlobOid, ModuleBindings>;
};

type QueryOverlay = {
  aliases: ReadonlyMap<string, string>;
  ghosts: ReadonlySet<string>;
};

type ImportSiteHit = {
  importer: string;
  binding: ImportBinding;
};

type SnapshotKey =
  | { kind: "commit-tree"; value: string }
  | { kind: "staged"; value: string }
  | { kind: "worktree"; value: string };

type ReferenceQuery = {
  term: string;
  changed?: boolean;
  direct?: readonly ImportSiteHit[];
  hits: readonly ImportSiteHit[];
};

type PendingReference = {
  term: string;
  hit: ImportSiteHit;
};

export async function buildReferenceContexts(
  snapshot: ImpactSnapshot,
  changedFiles: ChangedFileContext[],
  skippedFiles: DiffFile[],
  diagnostics: string[],
  degradations: ReviewContextDegradation[] = [],
): Promise<ReferenceContext[]> {
  if (!changedFiles.some(({ file }) => isTsModulePath(file.path))) return [];

  const typescript = loadTypescript();
  if (!typescript) {
    addDiagnostic(
      diagnostics,
      "TypeScript import index unavailable; reviewing without reference context.",
    );
    addDegradation(degradations, "impact-index-unavailable");
    return [];
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("TypeScript import index deadline exceeded."));
  }, 10_000);
  timer.unref();

  try {
    const graph = await openImpactGraph(
      snapshot,
      diagnostics,
      degradations,
      typescript.version,
      controller.signal,
    );
    controller.signal.throwIfAborted();
    clearTimeout(timer);
    return await referencesFromGraph(
      graph,
      overlayFromDiff(snapshot.diff),
      snapshot.source,
      changedFiles,
      skippedFiles,
    );
  } catch (error) {
    addDiagnostic(
      diagnostics,
      timedOut
        ? "TypeScript import index timed out after 10 seconds; review continued without reference context."
        : `TypeScript import index failed: ${formatError(error)}.`,
    );
    addDegradation(degradations, timedOut ? "impact-index-timeout" : "impact-index-failed");
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function openImpactGraph(
  snapshot: ImpactSnapshot,
  diagnostics: string[],
  degradations: ReviewContextDegradation[],
  parserVersion: string,
  signal: AbortSignal,
): Promise<ImpactGraph> {
  const listed = await snapshot.source.listModules(signal);
  const files = new Map<string, BlobOid>();
  for (const [path, oid] of listed) {
    signal.throwIfAborted();
    if (!isTsModulePath(path)) continue;
    try {
      files.set(path, asBlobOid(oid));
    } catch {
      addDiagnostic(diagnostics, `TypeScript import index ignored ${path}: invalid git blob oid.`);
      addDegradation(degradations, "impact-index-invalid-blob");
    }
  }

  const key = await snapshotKey(snapshot, files, signal);
  const impactDir = join(await getSharedDiffOwlDir(), "impact");
  signal.throwIfAborted();
  const cachedTree = await readTreeFile(impactDir, key);
  signal.throwIfAborted();
  if (!cachedTree || !mapsEqual(cachedTree, files)) {
    await writeTreeFile(impactDir, key, files);
  }

  const bindings = new Map<BlobOid, ModuleBindings>();
  const checkedOids = new Set<BlobOid>();
  const uncached = new Map<string, BlobOid>();
  for (const [path, oid] of files) {
    if (checkedOids.has(oid)) continue;
    checkedOids.add(oid);
    signal.throwIfAborted();
    const cached = await readBlobFile(impactDir, oid, parserVersion);
    if (cached) {
      bindings.set(oid, cached);
      continue;
    }
    uncached.set(path, oid);
  }

  if (uncached.size === 0) return { files, bindings };

  const processRead = async (result: ContextSourceModuleRead, oid: BlobOid): Promise<void> => {
    signal.throwIfAborted();
    if (result.status === "skipped") {
      addDiagnostic(
        diagnostics,
        `TypeScript import index skipped ${result.path}: ${result.reason}.`,
      );
      addDegradation(degradations, "impact-index-module-skipped");
      return;
    }

    let parsed: ModuleBindings | undefined;
    try {
      parsed = parseModuleBindings({ path: result.path, content: result.content, oid });
    } catch (error) {
      addDiagnostic(
        diagnostics,
        `TypeScript import index skipped ${result.path}: ${formatError(error)}.`,
      );
      addDegradation(degradations, "impact-index-module-skipped");
      return;
    }
    signal.throwIfAborted();
    if (!parsed) {
      addDiagnostic(
        diagnostics,
        `TypeScript import index skipped ${result.path}: parser returned no bindings.`,
      );
      addDegradation(degradations, "impact-index-module-skipped");
      return;
    }
    bindings.set(oid, parsed);
    await writeBlobFile(impactDir, parsed, parserVersion);
  };

  for await (const result of snapshot.source.readModules(uncached, MAX_PARSE_FILE_BYTES, signal)) {
    const oid = uncached.get(result.path);
    if (oid) await processRead(result, oid);
  }

  return { files, bindings };
}

function overlayFromDiff(diff: DiffResult): QueryOverlay {
  const aliases = new Map<string, string>();
  const ghosts = new Set<string>();

  for (const file of diff.files) {
    switch (file.status) {
      case "renamed":
        aliases.set(file.oldPath, file.path);
        break;
      case "deleted":
        ghosts.add(file.path);
        break;
      case "added":
      case "modified":
        break;
      default: {
        const _exhaustive: never = file;
        throw new Error(`Unhandled diff file: ${String(_exhaustive)}`);
      }
    }
  }

  return { aliases, ghosts };
}

function invertImports(
  graph: ImpactGraph,
  overlay: QueryOverlay,
  ignoredPaths: ReadonlySet<string>,
): ReadonlyMap<string, readonly ImportSiteHit[]> {
  const paths = resolutionPaths(graph, overlay);
  const inverted = new Map<string, ImportSiteHit[]>();

  for (const [importer, oid] of graph.files) {
    if (ignoredPaths.has(importer)) continue;
    const bindings = graph.bindings.get(oid);
    if (!bindings) continue;

    for (const binding of bindings.imports) {
      const resolved = resolveSpecifier(importer, binding.specifier, paths);
      if (!resolved) continue;
      const target = overlay.aliases.get(resolved) ?? resolved;
      const hits = inverted.get(target) ?? [];
      hits.push({ importer, binding });
      inverted.set(target, hits);
    }
  }

  return inverted;
}

async function referencesFromGraph(
  graph: ImpactGraph,
  overlay: QueryOverlay,
  source: ReviewContextSource,
  changedFiles: ChangedFileContext[],
  skippedFiles: DiffFile[],
): Promise<ReferenceContext[]> {
  const ignoredPaths = new Set([
    ...changedFiles.map((file) => file.file.path),
    ...skippedFiles.map((file) => file.path),
  ]);
  const inverted = invertImports(graph, overlay, ignoredPaths);
  const terms = new Map<string, ReferenceQuery[]>();
  for (const query of referenceQueries(graph, changedFiles, inverted)) {
    if (terms.size >= MAX_REFERENCE_TERMS && !terms.has(query.term)) continue;
    const group = terms.get(query.term) ?? [];
    group.push(query);
    terms.set(query.term, group);
  }

  // A module and one or more exports may share a term. Rank the whole group
  // before deduplicating so the module cannot consume the caller excerpt slots.
  const pending: PendingReference[] = [];
  for (const [term, group] of terms) {
    const seen = new Set<string>();
    const changed = group.filter((query) => query.changed);
    const other = group.filter((query) => !query.changed);
    const ranked = [changed, other].flatMap((queries) => [
      ...queries.flatMap((query) => query.direct ?? []),
      ...queries.flatMap((query) => query.hits),
    ]);
    for (const hit of ranked) {
      const key = [hit.importer, JSON.stringify(hit.binding)].join("\0");
      if (seen.has(key)) continue;
      seen.add(key);
      pending.push({ term, hit });
    }
  }

  const matches = await addReferenceSnippets(source, pending);
  const byTerm = new Map<string, ReferenceMatch[]>();
  for (const [index, reference] of pending.entries()) {
    const termMatches = byTerm.get(reference.term) ?? [];
    const match = matches[index];
    if (!match) continue;
    termMatches.push(match);
    byTerm.set(reference.term, termMatches);
  }

  return Array.from(byTerm, ([term, matches]) => ({ term, matches }));
}

function referenceQueries(
  graph: ImpactGraph,
  changedFiles: ChangedFileContext[],
  inverted: ReadonlyMap<string, readonly ImportSiteHit[]>,
): ReferenceQuery[] {
  // Prefer module locations across the diff, then changed exports, then other exports.
  const modules: ReferenceQuery[] = [];
  const changedExports: ReferenceQuery[] = [];
  const fallback: ReferenceQuery[] = [];
  for (const changedFile of changedFiles) {
    const target = changedFile.file.path;
    const hits = inverted.get(target);
    if (!hits || !isTsModulePath(target)) continue;
    // The graph resolves exact paths, including short names such as db.ts.
    modules.push({ term: basename(target, extname(target)), hits });
    const oid = graph.files.get(target);
    const bindings = oid ? graph.bindings.get(oid) : undefined;
    if (!bindings) continue;
    // A default declaration and a named export can share a display term.
    // Rank their callers by public export name before grouping them for display.
    const termsByExport = new Map<string, string>();
    const changedLocals = new Set(changedFile.astSymbols.map((symbol) => symbol.name));
    const changedLines = [...changedFile.changedLines].sort((a, b) => a - b);
    const changedLineSet = new Set(changedLines);
    const changed = new Set<string>();
    for (const binding of bindings.exports) {
      if (binding.kind === "star" || !binding.name) continue;
      const name = binding.kind === "default" ? "default" : binding.name;
      const localName = binding.kind === "default" ? binding.name : binding.localName;
      termsByExport.set(name, binding.name);
      const editedExport =
        binding.kind === "named" &&
        binding.statementLine !== undefined &&
        (changedLineSet.has(binding.statementLine) ||
          (binding.sourceLine !== undefined && changedLineSet.has(binding.sourceLine)) ||
          intersectsChangedLines(changedLines, binding.line, binding.endLine ?? binding.line));
      if ((localName && changedLocals.has(localName)) || editedExport) changed.add(name);
    }
    const sites = importSitesByName(hits);
    const changedNames = [...changed].sort(
      (left, right) => Number(sites.direct.has(right)) - Number(sites.direct.has(left)),
    );
    const candidates = new Set([...changedNames, ...termsByExport.keys()]);
    const selected = new Set<string>();
    for (const name of candidates) {
      const term = termsByExport.get(name);
      if (!term || term.length < 3 || (selected.size >= 4 && !selected.has(term))) continue;
      // A star re-export forwards named exports but excludes the default.
      const direct = sites.direct.get(name) ?? [];
      const indirect = name === "default" ? sites.namespace : sites.namespace.concat(sites.stars);
      if (!direct.length && !indirect.length) continue;
      const edited = changed.has(name);
      const queries = edited ? changedExports : fallback;
      queries.push({ term, changed: edited, direct, hits: indirect });
      selected.add(term);
    }
  }
  changedExports.sort(
    (left, right) => Number(Boolean(right.direct?.length)) - Number(Boolean(left.direct?.length)),
  );
  return modules.concat(changedExports, fallback);
}

function intersectsChangedLines(lines: readonly number[], start: number, end: number): boolean {
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (lines[middle]! < start) low = middle + 1;
    else high = middle;
  }
  return low < lines.length && lines[low]! <= end;
}

function importSitesByName(hits: readonly ImportSiteHit[]) {
  const direct = new Map<string, ImportSiteHit[]>();
  const namespace: ImportSiteHit[] = [];
  const stars: ImportSiteHit[] = [];
  for (const hit of hits) {
    const clause = hit.binding.clause;
    switch (clause.kind) {
      case "namespace":
        namespace.push(hit);
        break;
      case "export-star":
        stars.push(hit);
        break;
      case "named":
      case "default":
        for (const name of clause.kind === "default" ? ["default"] : clause.names) {
          const sites = direct.get(name) ?? [];
          sites.push(hit);
          direct.set(name, sites);
        }
        break;
      case "side-effect":
        break;
      default: {
        const _exhaustive: never = clause;
        return _exhaustive;
      }
    }
  }
  return { direct, namespace, stars };
}

function resolutionPaths(graph: ImpactGraph, overlay: QueryOverlay): ReadonlySet<string> {
  return new Set([...graph.files.keys(), ...overlay.aliases.keys(), ...overlay.ghosts]);
}

async function addReferenceSnippets(
  source: ReviewContextSource,
  references: PendingReference[],
): Promise<ReferenceMatch[]> {
  const files = new Map<string, string>();
  const excerptReferences = new Set<PendingReference>();
  const locationsByTerm = new Map<string, Set<string>>();
  for (const reference of references) {
    const locations = locationsByTerm.get(reference.term) ?? new Set<string>();
    const key = `${reference.hit.importer}\0${reference.hit.binding.line}`;
    if (!locations.has(key) && locations.size >= MAX_REFERENCE_SNIPPETS_PER_TERM) continue;
    locations.add(key);
    locationsByTerm.set(reference.term, locations);
    excerptReferences.add(reference);
  }

  await Promise.all(
    [...new Set([...excerptReferences].map((reference) => reference.hit.importer))].map(
      async (path) => {
        try {
          const result = await source.read(path, MAX_PARSE_FILE_BYTES);
          if (result.status === "loaded" && !result.content.includes("\0")) {
            files.set(path, result.content);
          }
        } catch {
          return;
        }
      },
    ),
  );

  return references.map((reference) => {
    const { hit } = reference;
    const content = excerptReferences.has(reference) ? files.get(hit.importer) : undefined;
    const lines = content?.split("\n");
    const fullText =
      lines?.[hit.binding.line - 1]?.trim() ??
      `import from ${JSON.stringify(hit.binding.specifier)}`;
    const match: ReferenceMatch = {
      path: hit.importer,
      line: hit.binding.line,
      text: describeImport(hit.binding),
      fullText,
    };
    if (
      !content ||
      Buffer.byteLength(content, "utf8") > MAX_REFERENCE_SNIPPET_FILE_BYTES ||
      !lines
    ) {
      return match;
    }

    const start = Math.max(1, hit.binding.line - REFERENCE_SNIPPET_RADIUS);
    const end = Math.min(lines.length, hit.binding.line + REFERENCE_SNIPPET_RADIUS);
    const snippet = lines
      .slice(start - 1, end)
      .map((line, index) => `${start + index}: ${line}`)
      .join("\n");
    return {
      ...match,
      snippet: truncateSnippet(snippet),
      snippetStartLine: start,
      snippetEndLine: end,
    };
  });
}

function describeImport(binding: ImportBinding): string {
  const specifier = JSON.stringify(binding.specifier);
  const clause = binding.clause;
  switch (clause.kind) {
    case "named":
      return `named imports { ${clause.names.join(", ")} } from ${specifier}`;
    case "default":
      return `default import ${clause.local} from ${specifier}`;
    case "namespace":
      return `namespace import ${clause.local} from ${specifier}`;
    case "side-effect":
      return `side-effect import ${specifier}`;
    case "export-star":
      return `re-export * from ${specifier}`;
    default: {
      const _exhaustive: never = clause;
      return _exhaustive;
    }
  }
}

function truncateSnippet(snippet: string): string {
  if (snippet.length <= MAX_REFERENCE_SNIPPET_CHARS) return snippet;
  return `${snippet.slice(0, MAX_REFERENCE_SNIPPET_CHARS)}\n... [truncated]`;
}

async function snapshotKey(
  snapshot: ImpactSnapshot,
  files: ReadonlyMap<string, BlobOid>,
  signal: AbortSignal,
): Promise<SnapshotKey> {
  signal.throwIfAborted();
  switch (snapshot.source.kind) {
    case "git-commit": {
      const { stdout } = await execa("git", ["rev-parse", `${snapshot.source.sha}^{tree}`], {
        cwd: snapshot.root,
        cancelSignal: signal,
      });
      signal.throwIfAborted();
      const tree = stdout.trim();
      if (!GIT_OBJECT_ID.test(tree)) {
        throw new Error(`Invalid git tree oid: ${tree}`);
      }
      return { kind: "commit-tree", value: tree };
    }
    case "git-index":
      return { kind: "staged", value: fingerprintFiles(files) };
    case "worktree":
      return { kind: "worktree", value: fingerprintFiles(files) };
    default: {
      const _exhaustive: never = snapshot.source;
      throw new Error(`Unhandled context source: ${String(_exhaustive)}`);
    }
  }
}

function fingerprintFiles(files: ReadonlyMap<string, BlobOid>): string {
  const hash = createHash("sha256");
  for (const [path, oid] of [...files].sort(([left], [right]) => left.localeCompare(right))) {
    hash.update(path);
    hash.update("\0");
    hash.update(oid);
    hash.update("\n");
  }
  return hash.digest("hex");
}

function snapshotKeyValue(key: SnapshotKey): string {
  switch (key.kind) {
    case "commit-tree":
      return `commit-tree:${key.value}`;
    case "staged":
      return `staged:${key.value}`;
    case "worktree":
      return `worktree:${key.value}`;
    default: {
      const _exhaustive: never = key;
      return _exhaustive;
    }
  }
}

function snapshotKeyFileName(key: SnapshotKey): string {
  return `${snapshotKeyValue(key).replace(":", "-")}.json`;
}

async function readBlobFile(
  impactDir: string,
  oid: BlobOid,
  parserVersion: string,
): Promise<ModuleBindings | undefined> {
  const record = await readJson(join(impactDir, "blobs", `${oid}.json`), BlobCacheRecordSchema);
  if (!record || record.parserVersion !== parserVersion || record.oid !== oid) return undefined;
  return { oid: record.oid, exports: record.exports, imports: record.imports };
}

async function writeBlobFile(
  impactDir: string,
  bindings: ModuleBindings,
  parserVersion: string,
): Promise<void> {
  await writeJsonAtomic(join(impactDir, "blobs", `${bindings.oid}.json`), {
    version: IMPACT_SCHEMA_VERSION,
    parserVersion,
    oid: bindings.oid,
    exports: bindings.exports,
    imports: bindings.imports,
  });
}

async function readTreeFile(
  impactDir: string,
  key: SnapshotKey,
): Promise<ReadonlyMap<string, BlobOid> | undefined> {
  const record = await readJson(
    join(impactDir, "trees", snapshotKeyFileName(key)),
    TreeCacheRecordSchema,
  );
  if (!record || record.key !== snapshotKeyValue(key)) return undefined;
  return new Map(Object.entries(record.files));
}

async function writeTreeFile(
  impactDir: string,
  key: SnapshotKey,
  files: ReadonlyMap<string, BlobOid>,
): Promise<void> {
  await writeJsonAtomic(join(impactDir, "trees", snapshotKeyFileName(key)), {
    version: IMPACT_SCHEMA_VERSION,
    key: snapshotKeyValue(key),
    files: Object.fromEntries([...files].sort(([left], [right]) => left.localeCompare(right))),
  });
}

async function readJson<Output>(
  path: string,
  schema: z.ZodType<Output>,
): Promise<Output | undefined> {
  try {
    const result = schema.safeParse(JSON.parse(await readFile(path, "utf8")));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

async function writeJsonAtomic(path: string, value: ImpactCacheRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, "utf8");
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function mapsEqual(
  left: ReadonlyMap<string, BlobOid>,
  right: ReadonlyMap<string, BlobOid>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [path, oid] of left) {
    if (right.get(path) !== oid) return false;
  }
  return true;
}

function formatError<Failure>(error: Failure): string {
  return error instanceof Error ? error.message : String(error);
}

function addDiagnostic(diagnostics: string[], diagnostic: string): void {
  if (!diagnostics.includes(diagnostic)) diagnostics.push(diagnostic);
}

function addDegradation(
  degradations: ReviewContextDegradation[],
  code: ReviewContextDegradation["code"],
  count = 1,
): void {
  degradations.push({ code, count });
}
