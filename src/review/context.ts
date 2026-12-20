import { basename, posix } from "node:path";
import picomatch from "picomatch";
import { getProjectRoot, type DiffOwlConfig, type ReviewContextDepth } from "../config.js";
import {
  getBranchDiff,
  getCommitComparison,
  getStagedDiff,
  withStagedIndex,
  parseDiffPatches,
  type DiffFile,
  type DiffResult,
} from "../git/diff.js";
import { extractAstSymbols } from "./ast/index.js";
import {
  createFilesystemContextSource,
  createGitContextSource,
  readGitEntries,
  toPosixGitPath,
  type ReviewContextSource,
} from "./context-source.js";
import type {
  ChangedFileContext,
  RelatedFileContext,
  ReviewContext,
  ReviewContextDegradation,
} from "./context-types.js";
import { buildReferenceContexts } from "./impact.js";
import type { ReviewTarget } from "./target.js";
import type { ReviewBackend } from "./backend-selection.js";

export { renderReviewContext, renderReviewContextDocument } from "./context-render.js";
export type {
  AstSymbolContext,
  ChangedFileContext,
  ReferenceContext,
  ReferenceMatch,
  RelatedFileContext,
  RenderReviewContextOptions,
  ReviewContext,
} from "./context-types.js";
export type { ReviewTarget } from "./target.js";

const MAX_FILE_CHARS = 12_000;
const MAX_RELATED_FILE_CHARS = 6_000;
const MAX_INLINE_FILE_CHARS = 2_000;
const MAX_INLINE_FILE_LINES = 80;
export const MAX_CONTEXT_FILE_BYTES = 512 * 1024;
const MIN_CHANGED_RATIO_FOR_INLINE_CONTENT = 0.4;

const LOCKFILE_EXCLUDES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
]);

type TextFileResult =
  | { status: "loaded"; content: string; fullContent: string; truncated: boolean }
  | { status: "skipped"; reason: string };

export interface LoadedReviewSnapshot {
  root: string;
  target: ReviewTarget;
  /** Resolved base ref tip for branch reviews. */
  baseCommit: string | null;
  /** Commit used as the left side of the captured diff. */
  mergeBaseCommit: string | null;
  targetCommit: string | null;
  diff: DiffResult;
  source: ReviewContextSource;
  /** Facts about the comparison the reviewer needs; never a coverage degradation. */
  notes?: string[];
}

export async function buildReviewContext(
  target: ReviewTarget,
  config: DiffOwlConfig,
  depth: ReviewContextDepth = config.context.depth,
): Promise<ReviewContext> {
  return buildReviewContextFromDiff(
    await loadReviewSnapshot(getProjectRoot(), target),
    config,
    depth,
  );
}

const MERGE_SCOPE_NOTE =
  "Merge commit: the diff compares the automatic merge of its parents with the commit, so it shows only conflict resolutions and edits no parent made. Removed lines in conflicted files can include conflict markers.";

export async function loadReviewSnapshot(
  root: string,
  target: ReviewTarget,
  reviewer?: { backend: ReviewBackend; depth: ReviewContextDepth },
): Promise<LoadedReviewSnapshot> {
  switch (target.kind) {
    case "staged": {
      // Only Antigravity's read/search protocol needs a complete pinned blob inventory.
      const pin = reviewer?.backend === "antigravity" && reviewer.depth === "default";
      const { index, diff } = pin
        ? await withStagedIndex(root, async (env) => {
            const diff = await getStagedDiff(root, { env });
            // A truncated diff can still reach the reviewer without any parsed files.
            const index =
              diff.files.length || diff.diagnostics?.length
                ? await readGitEntries(root, null, { env })
                : undefined;
            return { diff, index };
          })
        : { diff: await getStagedDiff(root), index: undefined };
      return {
        root,
        target,
        baseCommit: null,
        mergeBaseCommit: null,
        targetCommit: null,
        diff,
        source: createGitContextSource(root, { kind: "staged", index }),
      };
    }
    case "commit":
    case "last-commit": {
      const comparison = await getCommitComparison(
        target.kind === "commit" ? target.ref : "HEAD",
        root,
      );
      return {
        root,
        target,
        baseCommit: comparison.baseCommit,
        mergeBaseCommit: null,
        targetCommit: comparison.headCommit,
        diff: comparison.diff,
        source: createGitContextSource(root, { kind: "commit", sha: comparison.headCommit }),
        notes: comparison.scope === "merge" ? [MERGE_SCOPE_NOTE] : [],
      };
    }
    case "base": {
      const branch = await getBranchDiff(target.ref, root);
      return {
        root,
        target: { kind: "base", ref: branch.baseRef },
        baseCommit: branch.baseCommit,
        mergeBaseCommit: branch.mergeBaseCommit,
        targetCommit: branch.headCommit,
        diff: branch.diff,
        source: createGitContextSource(root, { kind: "commit", sha: branch.headCommit }),
      };
    }
  }
}

export async function buildReviewContextFromDiff(
  snapshot: {
    root: string;
    target: ReviewTarget;
    diff: DiffResult;
    source?: ReviewContextSource;
    notes?: string[];
  },
  config: DiffOwlConfig,
  depth: ReviewContextDepth = config.context.depth,
): Promise<ReviewContext> {
  const { root, target, diff: diffResult } = snapshot;
  const source = snapshot.source ?? createFilesystemContextSource(root);
  const shouldReviewFile = reviewFileFilter(config);
  const reviewableFiles = diffResult.files.filter((file) => shouldReviewFile(file.path));
  const skippedFiles = diffResult.files.filter((file) => !shouldReviewFile(file.path));
  const patches =
    diffResult.patches ??
    parseDiffPatches(diffResult.raw, { truncated: !!diffResult.diagnostics?.length });
  const changedLines = new Map<string, number[]>();
  const gitlinks = new Set<string>();
  const modeLessMoves = new Set<string>();
  for (const patch of patches) {
    if (patch.destinationMode === "160000") gitlinks.add(patch.file.path);
    if (
      !patch.destinationMode &&
      (patch.file.status === "renamed" || patch.file.status === "copied")
    ) {
      modeLessMoves.add(patch.file.path);
    }
    const previous = changedLines.get(patch.file.path);
    changedLines.set(
      patch.file.path,
      previous ? previous.concat(patch.changedLines) : patch.changedLines,
    );
  }
  // Pure renames and copies have no index mode in the patch. Resolve their modes together
  // against the same Git source as the diff before reading any file contents.
  const movePaths = reviewableFiles
    .filter((file) => modeLessMoves.has(file.path))
    .map((file) => file.path);
  const modes =
    source.kind !== "worktree" && movePaths.length > 0 && source.fileModes
      ? await source.fileModes(movePaths).catch(() => new Map<string, string>())
      : new Map<string, string>();
  const changedFileResults = await Promise.all(
    reviewableFiles.map(async (file) => {
      const mode =
        gitlinks.has(file.path) || modes.get(file.path) === "160000"
          ? "gitlink"
          : source.kind !== "worktree" && modeLessMoves.has(file.path) && !modes.has(file.path)
            ? "unavailable"
            : "file";
      return buildChangedFileContext(source, file, changedLines.get(file.path) ?? [], mode);
    }),
  );
  const changedFiles = changedFileResults.map((result) => result.fileContext);
  const diagnostics: string[] = [...(snapshot.notes ?? []), ...(diffResult.diagnostics ?? [])];
  const degradations: ReviewContextDegradation[] = [];
  if ((diffResult.diagnostics?.length ?? 0) > 0) {
    degradations.push({
      code: "diff-output-truncated",
      count: diffResult.diagnostics!.length,
    });
  }
  degradations.push(...changedFileResults.flatMap((result) => result.degradations));
  addUniqueDiagnostics(
    diagnostics,
    changedFileResults.flatMap((result) => result.diagnostics),
  );
  const relatedFiles =
    depth === "shallow" ? [] : await buildRelatedFileContexts(source, reviewableFiles);
  const truncatedRelatedFiles = relatedFiles.filter((file) => file.truncated).length;
  if (truncatedRelatedFiles > 0) {
    degradations.push({ code: "related-file-truncated", count: truncatedRelatedFiles });
  }
  const references =
    depth === "shallow"
      ? []
      : await buildReferenceContexts(
          { root, target, diff: diffResult, source },
          changedFiles,
          skippedFiles,
          diagnostics,
          degradations,
        );
  return {
    target,
    depth,
    diff: { ...diffResult, patches },
    changedFiles,
    skippedFiles,
    relatedFiles,
    references,
    diagnostics,
    degradations,
  };
}

async function buildChangedFileContext(
  source: ReviewContextSource,
  file: DiffFile,
  changedLines: number[],
  mode: "file" | "gitlink" | "unavailable",
): Promise<{
  fileContext: ChangedFileContext;
  diagnostics: string[];
  degradations: ReviewContextDegradation[];
}> {
  if (file.status === "deleted" || mode !== "file") {
    return {
      fileContext: {
        file,
        imports: [],
        symbols: [],
        changedLines,
        astSymbols: [],
        // Gitlinks name commits in another repository, so there is no file to read here.
        content: {
          status: "skipped",
          reason:
            file.status === "deleted"
              ? "deleted file"
              : mode === "gitlink"
                ? "Git submodule"
                : "Git file mode unavailable",
        },
      },
      diagnostics: [],
      degradations: mode === "unavailable" ? [{ code: "changed-file-unavailable", count: 1 }] : [],
    };
  }

  const contentResult = await readTextFile(source, file.path, MAX_FILE_CHARS);
  if (contentResult.status === "skipped") {
    return {
      fileContext: {
        file,
        imports: [],
        symbols: [],
        changedLines,
        astSymbols: [],
        content: { status: "skipped", reason: contentResult.reason },
      },
      diagnostics: [],
      degradations: [{ code: "changed-file-unavailable", count: 1 }],
    };
  }

  const analysisContent = contentResult.fullContent;
  const astResult = extractAstSymbols(file.path, analysisContent, changedLines);
  const degradations: ReviewContextDegradation[] = [];
  const render =
    astResult.symbols.length > 0
      ? "ast-symbols"
      : shouldRenderFullFileContent(file, analysisContent)
        ? "full"
        : "diff-only";
  if (contentResult.truncated && render === "full") {
    degradations.push({ code: "changed-file-truncated", count: 1 });
  }
  const truncatedSymbols = astResult.symbols.filter((symbol) => symbol.truncated).length;
  if (truncatedSymbols > 0) {
    degradations.push({ code: "ast-symbol-truncated", count: truncatedSymbols });
  }
  if (astResult.degradationCode !== undefined) {
    degradations.push({ code: astResult.degradationCode, count: 1 });
  }
  return {
    fileContext: {
      file,
      imports: extractImports(analysisContent),
      symbols: mergeSymbols(
        extractSymbols(analysisContent),
        astResult.symbols.map((symbol) => symbol.name),
      ),
      changedLines,
      astSymbols: astResult.symbols,
      content: {
        status: "loaded",
        text: contentResult.content,
        truncated: contentResult.truncated,
        render,
      },
    },
    diagnostics: astResult.diagnostics ?? [],
    degradations,
  };
}

async function buildRelatedFileContexts(
  source: ReviewContextSource,
  files: DiffFile[],
): Promise<RelatedFileContext[]> {
  const seen = new Set<string>();
  const related: RelatedFileContext[] = [];

  for (const file of files) {
    if (file.status === "deleted") continue;

    for (const candidate of testCandidates(file.path)) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);

      const result = await readTextFile(source, candidate, MAX_RELATED_FILE_CHARS);
      if (result.status === "skipped") continue;

      related.push({
        path: candidate,
        reason: `Likely test file for ${file.path}`,
        content: result.content,
        truncated: result.truncated,
      });
    }
  }

  return related;
}

export function reviewFileFilter(config: DiffOwlConfig) {
  const include = picomatch(config.include.length ? config.include : ["**/*"]);
  const exclude = picomatch(config.exclude);
  return (path: string) =>
    !LOCKFILE_EXCLUDES.has(basename(path)) && include(path) && !exclude(path);
}

async function readTextFile(
  source: ReviewContextSource,
  path: string,
  maxChars: number,
): Promise<TextFileResult> {
  const raw = await source.read(path, MAX_CONTEXT_FILE_BYTES);
  if (raw.status === "skipped") return raw;
  if (raw.content.includes("\0")) return { status: "skipped", reason: "binary file" };

  const result = truncateText(raw.content, maxChars);
  return {
    status: "loaded",
    content: result.text,
    fullContent: raw.content,
    truncated: result.truncated,
  };
}

function extractImports(content: string): string[] {
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("import ") || /^export\s+.*\sfrom\s+/.test(line))
    .slice(0, 30);
}

function extractSymbols(content: string): string[] {
  const symbols = new Set<string>();
  const patterns = [
    /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
    /^(?:export\s+)?(?:class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm,
    /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=/gm,
  ];

  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      symbols.add(match[1]!);
    }
  }

  return [...symbols].slice(0, 30);
}

function shouldRenderFullFileContent(file: DiffFile, content: string): boolean {
  // A pure copy has no hunks, so the destination is the only source of its code.
  if (file.status === "copied" && file.additions === 0 && file.deletions === 0) return true;

  const totalLines = content.split("\n").length;
  if (content.length <= MAX_INLINE_FILE_CHARS && totalLines <= MAX_INLINE_FILE_LINES) {
    return true;
  }

  if (file.status === "added" || file.status === "copied") {
    return false;
  }

  const changedLineCount = file.additions + file.deletions;
  return changedLineCount / totalLines >= MIN_CHANGED_RATIO_FOR_INLINE_CONTENT;
}

function mergeSymbols(...groups: string[][]): string[] {
  const symbols = new Set<string>();
  for (const group of groups) {
    for (const symbol of group) {
      symbols.add(symbol);
    }
  }
  return [...symbols].slice(0, 30);
}

function testCandidates(path: string): string[] {
  const normalized = toPosixGitPath(path);
  const dir = posix.dirname(normalized);
  const ext = posix.extname(normalized);
  const base = posix.basename(normalized, ext);
  return [
    posix.join(dir, `${base}.test${ext}`),
    posix.join(dir, `${base}.spec${ext}`),
    posix.join(dir, "__tests__", `${base}.test${ext}`),
    posix.join(dir, "__tests__", `${base}.spec${ext}`),
  ];
}

function truncateText(text: string, maxChars: number) {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return {
    text: `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`,
    truncated: true,
  };
}

function addUniqueDiagnostics(target: string[], diagnostics: string[]): void {
  const seen = new Set(target);
  for (const diagnostic of diagnostics) {
    if (seen.has(diagnostic)) continue;
    seen.add(diagnostic);
    target.push(diagnostic);
  }
}
