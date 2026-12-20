import { basename } from "node:path";
import picomatch from "picomatch";
import {
  relatedTestExcludes,
  getProjectRoot,
  type DiffOwlConfig,
  type ReviewContextDepth,
} from "../config.js";
import {
  getBranchDiff,
  getCommitComparison,
  getStagedDiff,
  parseCombinedDiffLine,
  parseGitDiffLine,
  unescapePath,
  type DiffFile,
  type DiffResult,
} from "../git/diff.js";
import { analyzeSource } from "./ast/index.js";
import { MAX_CONTEXT_FILE_BYTES, truncateText } from "./context-excerpts.js";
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
): Promise<LoadedReviewSnapshot> {
  switch (target.kind) {
    case "staged":
      return {
        root,
        target,
        baseCommit: null,
        mergeBaseCommit: null,
        targetCommit: null,
        diff: await getStagedDiff(root),
        source: createGitContextSource(root, { kind: "staged" }),
      };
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
  const reviewableFiles = diffResult.files.filter((file) => shouldReviewFile(file.path, config));
  const skippedFiles = diffResult.files.filter((file) => !shouldReviewFile(file.path, config));
  const changedLines = getChangedLinesByFile(diffResult.raw);
  const changedFileResults = await Promise.all(
    reviewableFiles.map((file) =>
      buildChangedFileContext(source, file, changedLines.get(file.path), depth),
    ),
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
  const related =
    depth === "shallow"
      ? { files: [], omitted: 0 }
      : await buildRelatedFileContexts(source, changedFiles, changedLines, config, diagnostics);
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
          { root, target, diff: diffResult, source },
          changedFiles,
          skippedFiles,
          diagnostics,
          degradations,
        );
  return {
    target,
    depth,
    diff: diffResult,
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
): Promise<{
  fileContext: ChangedFileContext;
  diagnostics: string[];
  degradations: ReviewContextDegradation[];
}> {
  const changedLines = lines?.added ?? [];
  const loaded =
    file.status === "deleted"
      ? { status: "skipped" as const, reason: "deleted file" }
      : await readTextFile(source, file.path);
  if (loaded.status === "skipped") {
    return {
      fileContext: {
        file,
        imports: [],
        symbols: [],
        changedLines,
        astSymbols: [],
        content: loaded,
      },
      diagnostics: [],
      degradations:
        file.status === "deleted" ? [] : [{ code: "changed-file-unavailable", count: 1 }],
    };
  }

  const anchors = lines?.anchors ?? [];
  const analysis = await analyzeSource(file.path, loaded.content, changedLines, lines?.removed);
  const content = changedFileContent(
    file,
    loaded.content,
    anchors,
    analysis.astSymbols.length,
    depth,
  );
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
  config: DiffOwlConfig,
  diagnostics: string[],
): Promise<{ files: RelatedFileContext[]; omitted: number }> {
  const seen = new Set(files.map(({ file }) => toPosixGitPath(file.path)));
  const related: RelatedFileContext[] = [];
  const testScope = {
    include: config.include,
    exclude: relatedTestExcludes(config.exclude),
  };

  for (const { file } of files) {
    if (file.status === "deleted") continue;

    for (const candidate of testCandidates(toPosixGitPath(file.path))) {
      if (seen.has(candidate) || !shouldReviewFile(candidate, testScope)) continue;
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
      (path) => !seen.has(path) && shouldReviewFile(path, config),
    );
    return { files: related.concat(supplemental.excerpts), omitted: supplemental.omitted };
  } catch {
    diagnostics.push(
      "Could not collect supplemental related files. Review continued with the available context.",
    );
  }
  return { files: related, omitted: 0 };
}

function shouldReviewFile(
  path: string,
  config: Pick<DiffOwlConfig, "include" | "exclude">,
): boolean {
  if (LOCKFILE_EXCLUDES.has(basename(path))) return false;

  const include = config.include.length > 0 ? config.include : ["**/*"];
  if (!include.some((pattern) => picomatch.isMatch(path, pattern))) {
    return false;
  }

  return !config.exclude.some((pattern) => picomatch.isMatch(path, pattern));
}

async function readTextFile(source: ReviewContextSource, path: string): Promise<ContextSourceRead> {
  const raw = await source.read(path, MAX_CONTEXT_FILE_BYTES);
  if (raw.status === "skipped") return raw;
  if (raw.content.includes("\0")) return { status: "skipped", reason: "binary file" };

  return raw;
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
  if (depth === "shallow" || file.status === "added" || anchors.length === 0) {
    return { status: "loaded", render: "diff-only", ...copy };
  }

  return {
    status: "loaded",
    render: "nearby",
    ...nearbyLines(content, anchors, MAX_FILE_CHARS, NEARBY_LINE_RADIUS),
  };
}

function shouldRenderFullFileContent(file: DiffFile, content: string): boolean {
  const totalLines = content.split("\n").length;
  if (content.length <= MAX_INLINE_FILE_CHARS && totalLines <= MAX_INLINE_FILE_LINES) {
    return true;
  }

  if (file.status === "added") {
    return false;
  }

  const changedLineCount = file.additions + file.deletions;
  return changedLineCount / totalLines >= MIN_CHANGED_RATIO_FOR_INLINE_CONTENT;
}

interface ChangedLines {
  added: number[];
  removed: Map<number, string[]>;
  edits: string[];
  /** Post-image lines for excerpts, including the surviving line at each deletion. */
  anchors: number[];
}

function getChangedLinesByFile(rawDiff: string): Map<string, ChangedLines> {
  const changed = new Map<string, ChangedLines>();
  let currentPath: string | undefined;
  let newLine: number | undefined;
  let combinedParentCount: number | undefined;

  for (const line of rawDiff.split(/\r?\n/).map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l))) {
    const gitDiffPaths = parseGitDiffLine(line);
    if (gitDiffPaths) {
      currentPath = gitDiffPaths.pathB;
      newLine = undefined;
      combinedParentCount = undefined;
      continue;
    }

    const combinedPath = parseCombinedDiffLine(line);
    if (combinedPath) {
      currentPath = combinedPath;
      newLine = undefined;
      combinedParentCount = undefined;
      continue;
    }

    if (line.startsWith("rename to ")) {
      currentPath = unescapePath(line.slice("rename to ".length));
      continue;
    }

    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (hunkMatch) {
      // An empty range identifies the line immediately before the deletion.
      newLine = Number(hunkMatch[1]) + (hunkMatch[2] === "0" ? 1 : 0);
      combinedParentCount = undefined;
      continue;
    }

    const combinedHunkMatch = line.match(/^(@{3,}) (?:-\d+(?:,\d+)? )+\+(\d+)(?:,(\d+))? \1/);
    if (combinedHunkMatch) {
      newLine = Number(combinedHunkMatch[2]) + (combinedHunkMatch[3] === "0" ? 1 : 0);
      combinedParentCount = combinedHunkMatch[1]!.length - 1;
      continue;
    }

    if (!currentPath || newLine === undefined) continue;

    const width = combinedParentCount ?? 1;
    const prefix = line.slice(0, width);
    if (prefix.length !== width || !/^[ +-]+$/.test(prefix)) continue;
    if (prefix.includes("+") || prefix.includes("-")) {
      const lines: ChangedLines = changed.get(currentPath) ?? {
        added: [],
        anchors: [],
        edits: [],
        removed: new Map(),
      };
      const text = line.slice(width);
      lines.edits.push(text);
      // A run of removed lines points at a single position in the post-image.
      if (lines.anchors.at(-1) !== newLine) lines.anchors.push(newLine);
      if (prefix.includes("+")) {
        lines.added.push(newLine);
      } else {
        const removed = lines.removed.get(newLine) ?? [];
        // A combined diff has no single pre-image to reconstruct.
        if (!combinedParentCount) removed.push(text);
        lines.removed.set(newLine, removed);
      }
      changed.set(currentPath, lines);
    }
    if (!prefix.includes("-")) newLine++;
  }

  return changed;
}

function addUniqueDiagnostics(target: string[], diagnostics: string[]): void {
  const seen = new Set(target);
  for (const diagnostic of diagnostics) {
    if (seen.has(diagnostic)) continue;
    seen.add(diagnostic);
    target.push(diagnostic);
  }
}
