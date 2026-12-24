import type { DiffFile, DiffResult } from "../git/diff.js";
import type { ReviewContextDepth } from "../config.js";
import type { ReviewTarget } from "./target.js";
import { z } from "zod";

export interface ReviewContext {
  target: ReviewTarget;
  depth: ReviewContextDepth;
  diff: DiffResult;
  changedFiles: ChangedFileContext[];
  skippedFiles: DiffFile[];
  relatedFiles: RelatedFileContext[];
  references: ReferenceContext[];
  diagnostics: string[];
  degradations: ReviewContextDegradation[];
}

export const ReviewContextDegradationCodeSchema = z.enum([
  "ast-parser-unavailable",
  "typescript-ast-unavailable",
  "changed-file-unavailable",
  "changed-file-truncated",
  "file-outline-truncated",
  "ast-symbol-omitted",
  "ast-symbol-truncated",
  "diff-output-truncated",
  "impact-index-unavailable",
  "impact-index-timeout",
  "impact-index-invalid-blob",
  "impact-index-failed",
  "impact-index-module-skipped",
  "impact-index-results-truncated",
  "render-ast-symbol-omitted",
  "render-ast-symbol-truncated",
  "render-diff-truncated",
  "render-diff-missing",
  "render-reference-excerpt-omitted",
  "render-file-truncated",
  "related-file-truncated",
]);

export type ReviewContextDegradationCode = z.output<typeof ReviewContextDegradationCodeSchema>;

export interface ReviewContextDegradation {
  code: ReviewContextDegradationCode;
  count: number;
}

export interface ChangedFileContext {
  file: DiffFile;
  imports: string[];
  symbols: string[];
  changedLines: number[];
  changedExports?: string[];
  changedLocals?: string[];
  astSymbols: AstSymbolContext[];
  content: ChangedFileContent;
}

export type ChangedFileContent =
  /** `uncovered` marks a change the reviewer did not get. Deletions and submodules lack it. */
  | { status: "skipped"; reason: string; uncovered?: true }
  /** The file has no text to review, unlike a skipped file whose text could not be read. */
  | { status: "binary" }
  | {
      status: "loaded";
      text: string;
      truncated: boolean;
      render: "full" | "nearby" | "diff-only" | "ast-symbols";
      /** The diff hides part of the change, so the input budget must not omit this copy. */
      required?: true;
    };

export interface AstSymbolContext {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  text: string;
  truncated: boolean;
}

export interface RelatedFileContext {
  path: string;
  reason: string;
  content: string;
  truncated: boolean;
}

export interface ReferenceContext {
  term: string;
  matches: ReferenceMatch[];
}

export interface ReferenceMatch {
  path: string;
  line: number;
  text: string;
  fullText?: string;
  snippet?: string;
  snippetStartLine?: number;
  snippetEndLine?: number;
}

export interface RenderReviewContextOptions {
  depth?: ReviewContextDepth;
  /** Character budget for the rendered context; supplemental excerpts are omitted to fit it. */
  maxChars?: number;
}

export interface RenderedReviewContext {
  text: string;
  degradations: ReviewContextDegradation[];
}
