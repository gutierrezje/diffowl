import { basename } from "node:path";
import picomatch from "picomatch";
import { getProjectRoot, type DiffOwlConfig, type ReviewContextDepth } from "../config.js";
import {
  getBranchDiff,
  getCommitComparison,
  getStagedComparison,
  hidesChange,
  openStagedIndex,
  parseDiffPatches,
  type DiffFile,
  type DiffPatch,
  type DiffResult,
} from "../git/diff.js";
import { analyzeSource, type ParentEdits } from "./ast/index.js";
import { MAX_CONTEXT_FILE_BYTES, truncateText } from "./context-excerpts.js";
import { isBinaryFormat } from "./language.js";
import {
  createFilesystemContextSource,
  createGitContextSource,
  toPosixGitPath,
  type ReviewContextSource,
  type ContextSourceRead,
} from "./context-source.js";
import type {
  ChangedFileContent,
  ChangedFileContext,
  RelatedFileContext,
  ReviewContext,
  ReviewContextDegradation,
} from "./context-types.js";
import { buildReferenceContexts } from "./impact.js";
import { nearbyLines } from "./nearby.js";
import { findRelatedExcerpts } from "./related-context.js";
import { testCandidates } from "./related-tests.js";
import type { ReviewTarget } from "./target.js";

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
/** Git looks for a NUL byte this far into a file before it prints a patch as text. */
const GIT_BINARY_PROBE_BYTES = 8_000;
const NEARBY_LINE_RADIUS = 10;
const MAX_RELATED_FILE_CHARS = 6_000;
const MAX_INLINE_FILE_CHARS = 2_000;
const MAX_INLINE_FILE_LINES = 80;
const MIN_CHANGED_RATIO_FOR_INLINE_CONTENT = 0.4;

const LOCKFILE_EXCLUDES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
]);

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

/** Keep the same private index alive from diff capture through the last review tool call. */
export async function withReviewIndex<T>(
  root: string,
  target: ReviewTarget,
  run: (indexFile: string | undefined) => Promise<T>,
  openIndex = openStagedIndex,
): Promise<T> {
  if (target.kind !== "staged") return run(undefined);
  const index = await openIndex(root);
  try {
    return await run(index.path);
  } finally {
    await index.dispose();
  }
}

export async function buildReviewContext(
  target: ReviewTarget,
  config: DiffOwlConfig,
  depth: ReviewContextDepth = config.context.depth,
): Promise<ReviewContext> {
  const root = getProjectRoot();
  return withReviewIndex(root, target, async (indexFile) => {
    const snapshot = await loadReviewSnapshot(root, target, {
      includePath: reviewFileFilter(config),
      indexFile,
    });
    return buildReviewContextFromDiff(snapshot, config, depth);
  });
}

const MERGE_SCOPE_NOTE =
  "Merge commit: the diff compares the automatic merge of its parents with the commit, so it shows only conflict resolutions and edits no parent made. Removed lines in conflicted files can include conflict markers.";

export async function loadReviewSnapshot(
  root: string,
  target: ReviewTarget,
  {
    includePath,
    indexFile,
  }: { includePath?: (path: string) => boolean; indexFile?: string | undefined } = {},
): Promise<LoadedReviewSnapshot> {
  switch (target.kind) {
    case "staged": {
      const { diff, stagedDiffId } = await getStagedComparison(root, indexFile, includePath);
      return {
        root,
        target,
        baseCommit: null,
        mergeBaseCommit: null,
        targetCommit: null,
        diff,
        source: createGitContextSource(root, {
          kind: "staged",
          pinned: indexFile ? { indexFile, stagedDiffId } : undefined,
        }),
      };
    }
    case "commit":
    case "last-commit": {
      const comparison = await getCommitComparison(
        target.kind === "commit" ? target.ref : "HEAD",
        root,
        includePath,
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
      const branch = await getBranchDiff(target.ref, root, includePath);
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
  const include = reviewFileFilter(config);
  const reviewableFiles = diffResult.files.filter((file) => include(file.path));
  const skippedFiles = diffResult.files.filter((file) => !include(file.path));
  const patches =
    diffResult.patches ??
    parseDiffPatches(diffResult.raw, { truncated: !!diffResult.diagnostics?.length });
  const changes = getChangedLinesByFile(patches);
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
    reviewableFiles.map((file) => {
      const mode =
        gitlinks.has(file.path) || modes.get(file.path) === "160000"
          ? "gitlink"
          : source.kind !== "worktree" && modeLessMoves.has(file.path) && !modes.has(file.path)
            ? "unavailable"
            : "file";
      return buildChangedFileContext(source, file, changes.get(file.path), depth, mode);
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
  for (const { content } of changedFiles) {
    if (content.status === "skipped" && content.uncovered) {
      degradations.push({ code: "changed-file-unavailable", count: 1 });
    }
  }
  addUniqueDiagnostics(
    diagnostics,
    changedFileResults.flatMap((result) => result.diagnostics),
  );
  const related =
    depth === "shallow"
      ? { files: [], omitted: 0 }
      : await buildRelatedFileContexts(source, changedFiles, changes, include, diagnostics);
  const relatedFiles = related.files;
  const truncatedRelatedFiles =
    relatedFiles.filter((file) => file.truncated).length + related.omitted;
  if (truncatedRelatedFiles > 0) {
    degradations.push({ code: "related-file-truncated", count: truncatedRelatedFiles });
  }
  const references =
    depth === "shallow"
      ? []
      : await buildReferenceContexts(
          { root, target, diff: diffResult, source, include },
          changedFiles,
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
  lines: ChangedLines | undefined,
  depth: ReviewContextDepth,
  mode: "file" | "gitlink" | "unavailable",
): Promise<{
  fileContext: ChangedFileContext;
  diagnostics: string[];
  degradations: ReviewContextDegradation[];
}> {
  const changedLines = lines?.added ?? [];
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
          ...(file.status !== "deleted" && mode === "unavailable" && { uncovered: true }),
        },
      },
      diagnostics: [],
      degradations: [],
    };
  }

  const read = await readTextFile(source, file.path);
  const changeUnseen =
    read.status === "loaded" && !!lines?.changeHidden && !fitsInline(read.content);
  const loaded: ContextSourceRead = changeUnseen
    ? {
        status: "skipped",
        reason:
          "Git's diff does not show the whole change; set the file's diff attribute to show it, or exclude the file",
      }
    : read;
  if (loaded.status === "skipped") {
    const binary = await isBinaryFile(source, file.path);
    return {
      fileContext: {
        file,
        imports: [],
        symbols: [],
        changedLines,
        astSymbols: [],
        content: binary ? { status: "binary" } : { ...loaded, uncovered: true },
      },
      diagnostics: [],
      degradations: [],
    };
  }

  const anchors = lines?.anchors ?? [];
  const analysis = await analyzeSource(
    file.path,
    loaded.content,
    changedLines,
    lines?.removed,
    lines?.parents,
  );
  // Symbol excerpts follow the visible hunks, so only a full copy covers a hidden change.
  const content: Extract<ChangedFileContent, { status: "loaded" }> = lines?.changeHidden
    ? { status: "loaded", render: "full", text: loaded.content, truncated: false, required: true }
    : changedFileContent(file, loaded.content, anchors, analysis.astSymbols.length, depth);
  const degradations = analysis.degradations;
  if (content.truncated && (content.render === "full" || content.render === "nearby")) {
    degradations.push({ code: "changed-file-truncated", count: 1 });
  }
  return {
    fileContext: {
      file,
      imports: analysis.imports,
      symbols: analysis.symbols,
      changedLines,
      ...(analysis.changedExports && { changedExports: analysis.changedExports }),
      ...(analysis.changedLocals && { changedLocals: analysis.changedLocals }),
      astSymbols: analysis.astSymbols,
      content,
    },
    diagnostics: analysis.diagnostics ?? [],
    degradations,
  };
}

async function buildRelatedFileContexts(
  source: ReviewContextSource,
  files: ChangedFileContext[],
  changes: Map<string, ChangedLines>,
  include: (path: string) => boolean,
  diagnostics: string[],
): Promise<{ files: RelatedFileContext[]; omitted: number }> {
  const gitPath = (path: string) =>
    source.kind === "worktree" && process.platform === "win32" ? toPosixGitPath(path) : path;
  const seen = new Set(files.map(({ file }) => gitPath(file.path)));
  const related: RelatedFileContext[] = [];

  for (const { file } of files) {
    if (file.status === "deleted") continue;

    for (const candidate of testCandidates(gitPath(file.path))) {
      if (seen.has(candidate) || !include(candidate)) continue;
      seen.add(candidate);

      const result = await readTextFile(source, candidate);
      if (result.status === "skipped") continue;

      const excerpt = truncateText(result.content, MAX_RELATED_FILE_CHARS);
      related.push({
        path: candidate,
        reason: `Likely test file for ${file.path}`,
        content: excerpt.text,
        truncated: excerpt.truncated,
      });
    }
  }

  try {
    const supplemental = await findRelatedExcerpts(
      source,
      files,
      changes,
      (path) => !seen.has(path) && include(path),
    );
    return { files: related.concat(supplemental.excerpts), omitted: supplemental.omitted };
  } catch {
    diagnostics.push(
      "Could not collect supplemental related files. Review continued with the available context.",
    );
  }
  return { files: related, omitted: 0 };
}

export function reviewFileFilter(config: Pick<DiffOwlConfig, "include" | "exclude">) {
  const included = picomatch(config.include.length ? config.include : ["**/*"]);
  const excluded = picomatch(config.exclude);
  return (path: string) =>
    !LOCKFILE_EXCLUDES.has(basename(path)) && included(path) && !excluded(path);
}

async function readTextFile(source: ReviewContextSource, path: string): Promise<ContextSourceRead> {
  const raw = await source.read(path, MAX_CONTEXT_FILE_BYTES);
  if (raw.status === "skipped") return raw;
  if (raw.content.includes("\0")) return { status: "skipped", reason: "not readable as text" };

  return raw;
}

/**
 * Whether a file that `readTextFile` skipped has no text to review. A binary file does not block
 * coverage, so any other format containing NUL bytes counts as text we failed to read.
 */
async function isBinaryFile(source: ReviewContextSource, path: string): Promise<boolean> {
  if (!isBinaryFormat(path)) return false;
  const start = await source.readStart(path, GIT_BINARY_PROBE_BYTES);
  return start?.includes(0) ?? false;
}

function changedFileContent(
  file: DiffFile,
  content: string,
  anchors: number[],
  symbolCount: number,
  depth: ReviewContextDepth,
): Extract<ChangedFileContent, { status: "loaded" }> {
  const copy = truncateText(content, MAX_FILE_CHARS);
  if (symbolCount > 0) return { status: "loaded", render: "ast-symbols", ...copy };
  if (shouldRenderFullFileContent(file, content))
    return { status: "loaded", render: "full", ...copy };
  if (
    depth === "shallow" ||
    file.status === "added" ||
    file.status === "copied" ||
    !anchors.length
  ) {
    return { status: "loaded", render: "diff-only", ...copy };
  }

  return {
    status: "loaded",
    render: "nearby",
    ...nearbyLines(content, anchors, MAX_FILE_CHARS, NEARBY_LINE_RADIUS),
  };
}

function shouldRenderFullFileContent(file: DiffFile, content: string): boolean {
  // A pure copy has no hunks, so the destination is the only source of its code.
  if (file.status === "copied" && file.additions === 0 && file.deletions === 0) return true;

  if (fitsInline(content)) return true;

  if (file.status === "added" || file.status === "copied") {
    return false;
  }

  const changedLineCount = file.additions + file.deletions;
  return changedLineCount / content.split("\n").length >= MIN_CHANGED_RATIO_FOR_INLINE_CONTENT;
}

function fitsInline(content: string): boolean {
  return (
    content.length <= MAX_INLINE_FILE_CHARS && content.split("\n").length <= MAX_INLINE_FILE_LINES
  );
}

interface ChangedLines {
  added: number[];
  removed: Map<number, string[]>;
  parents?: ParentEdits[];
  edits: string[];
  /** Post-image lines for excerpts, including the surviving line at each deletion. */
  anchors: number[];
  /** The patch may not show the whole change. */
  changeHidden: boolean;
}

/** Add deletion anchors and edited text to the paths and added lines resolved by Git's patch parser. */
function getChangedLinesByFile(patches: readonly DiffPatch[]): Map<string, ChangedLines> {
  const changed = new Map<string, ChangedLines>();
  for (const patch of patches) {
    const lines: ChangedLines = {
      added: patch.changedLines,
      anchors: [],
      edits: [],
      removed: new Map(),
      changeHidden: hidesChange(patch),
    };
    let newLine: number | undefined;
    let combinedParentCount: number | undefined;
    for (const rawLine of patch.raw.split("\n")) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith("diff --")) {
        newLine = undefined;
        combinedParentCount = undefined;
        continue;
      }
      const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (hunk) {
        // An empty range identifies the line immediately before the deletion.
        newLine = Number(hunk[1]) + (hunk[2] === "0" ? 1 : 0);
        combinedParentCount = undefined;
        continue;
      }
      const combinedHunk = line.match(/^(@{3,}) (?:-\d+(?:,\d+)? )+\+(\d+)(?:,(\d+))? \1/);
      if (combinedHunk) {
        newLine = Number(combinedHunk[2]) + (combinedHunk[3] === "0" ? 1 : 0);
        combinedParentCount = combinedHunk[1]!.length - 1;
        // Keep anchors on octopus merges without parsing an unbounded number of parents.
        lines.parents ??=
          combinedParentCount === 2
            ? Array.from({ length: 2 }, () => ({
                added: new Set<number>(),
                removed: new Map<number, string[]>(),
              }))
            : [];
        continue;
      }
      if (newLine === undefined) continue;
      const width = combinedParentCount ?? 1;
      const prefix = line.slice(0, width);
      if (prefix.length !== width || !/^[ +-]+$/.test(prefix)) {
        // Git can omit the context prefix on empty lines.
        if (line === "" && !combinedParentCount) newLine++;
        continue;
      }
      if (prefix.includes("+") || prefix.includes("-")) {
        const text = line.slice(width);
        lines.edits.push(text);
        if (lines.anchors.at(-1) !== newLine) lines.anchors.push(newLine);
        if (combinedParentCount) {
          // A minus row belongs only to the parents marked with a minus.
          for (const [index, parent] of (lines.parents ?? []).entries()) {
            if (prefix[index] === "+") parent.added.add(newLine);
            if (prefix[index] === "-") addRemoval(parent.removed, newLine, text);
          }
          if (prefix.includes("-")) lines.removed.set(newLine, []);
        } else if (prefix === "-") {
          addRemoval(lines.removed, newLine, text);
        }
      }
      if (prefix.includes("+") || !prefix.includes("-")) newLine++;
    }
    changed.set(patch.file.path, lines);
  }
  return changed;
}

function addRemoval(removed: Map<number, string[]>, anchor: number, text: string) {
  const deleted = removed.get(anchor) ?? [];
  deleted.push(text);
  removed.set(anchor, deleted);
}

function addUniqueDiagnostics(target: string[], diagnostics: string[]): void {
  const seen = new Set(target);
  for (const diagnostic of diagnostics) {
    if (seen.has(diagnostic)) continue;
    seen.add(diagnostic);
    target.push(diagnostic);
  }
}
