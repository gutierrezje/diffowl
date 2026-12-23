import { MAX_AST_SYMBOL_CHARS, truncateText } from "./context-excerpts.js";
import { languageForPath } from "./language.js";
import { hidesChange, parseDiffPatches } from "../git/diff.js";
import { fence } from "./fence.js";
import type {
  RenderedReviewContext,
  RenderReviewContextOptions,
  ReviewContext,
  ReviewContextDegradationCode,
} from "./context-types.js";

const MAX_QUICK_DIFF_CHARS = 12_000;
const MAX_QUICK_SYMBOL_CHARS = 4_000;
const MAX_QUICK_FILE_CHARS = 4_000;
/**
 * Supplemental excerpts the input policy permits omitting, in omission order. Reference excerpts
 * go last: they show callers the diff cannot, while the other excerpts expand changed files.
 */
const OMISSION_ORDER = [
  "related-file-truncated",
  "render-file-truncated",
  "render-ast-symbol-omitted",
  "render-reference-excerpt-omitted",
] as const satisfies readonly ReviewContextDegradationCode[];

interface SupplementalExcerpt {
  text: string;
  omission: string;
  code: (typeof OMISSION_ORDER)[number];
}

type PlacedExcerpt = SupplementalExcerpt & { line: number };

export function renderReviewContext(
  context: ReviewContext,
  options: RenderReviewContextOptions = {},
): string {
  return renderReviewContextDocument(context, options).text;
}

export function renderReviewContextDocument(
  context: ReviewContext,
  options: RenderReviewContextOptions = {},
): RenderedReviewContext {
  const depth = options.depth ?? context.depth;
  const shallow = depth === "shallow";
  const lines: string[] = [];
  const excerpts: PlacedExcerpt[] = [];
  const degradations: RenderedReviewContext["degradations"] = [];
  const pushExcerpt = (excerpt: SupplementalExcerpt): void => {
    excerpts.push({ ...excerpt, line: lines.length });
    lines.push(excerpt.text);
  };

  lines.push("## Local Review Context");
  lines.push("");
  lines.push(`Mode: ${context.target.kind}`);
  lines.push(`Review depth: ${depth}`);
  lines.push("");
  lines.push("### Changed Files");
  lines.push(context.diff.summary || "No changed files detected.");
  if (context.skippedFiles.length > 0) {
    lines.push("");
    lines.push("Skipped by include/exclude rules:");
    lines.push(context.skippedFiles.map((file) => `- ${file.path}`).join("\n"));
  }
  if (context.diagnostics.length > 0) {
    lines.push("");
    lines.push("Context diagnostics:");
    lines.push(context.diagnostics.map((diagnostic) => `- ${diagnostic}`).join("\n"));
  }
  lines.push("");
  lines.push("### Diff");
  const includedPaths = new Set(context.changedFiles.map((fileContext) => fileContext.file.path));
  const patches = (
    context.diff.patches ??
    parseDiffPatches(context.diff.raw, { truncated: !!context.diff.diagnostics?.length })
  ).filter((patch) => includedPaths.has(patch.file.path));
  const pathsWithHiddenChanges = new Set(
    patches.filter(hidesChange).map((patch) => patch.file.path),
  );
  const renderedPaths = new Set(patches.map((patch) => patch.file.path));
  const missingPaths = [...includedPaths].filter((path) => !renderedPaths.has(path));
  if (missingPaths.length > 0) {
    degradations.push({ code: "render-diff-missing", count: missingPaths.length });
  }
  const diff =
    includedPaths.size === 0
      ? "No included file diffs."
      : patches.map((patch) => patch.raw).join("");
  const renderedDiff = shallow
    ? truncateText(diff, MAX_QUICK_DIFF_CHARS)
    : { text: diff, truncated: false };
  if (renderedDiff.truncated) degradations.push({ code: "render-diff-truncated", count: 1 });
  lines.push(fence(renderedDiff.text, "diff"));
  lines.push("");

  for (const fileContext of context.changedFiles) {
    lines.push(`### File Context: ${fileContext.file.path}`);
    lines.push(
      `Status: ${fileContext.file.status}; additions: ${fileContext.file.additions}; deletions: ${fileContext.file.deletions}`,
    );

    const outline: string[] = [];
    if (fileContext.imports.length > 0) {
      outline.push("Imports:", ...fileContext.imports.map((line) => `- ${line}`));
    }
    if (fileContext.symbols.length > 0) {
      if (outline.length > 0) outline.push("");
      outline.push("Symbols:", ...fileContext.symbols.map((name) => `- ${name}`));
    }
    if (outline.length > 0) {
      lines.push("");
      pushExcerpt({
        text: outline.join("\n"),
        omission: "_File outline omitted to fit the review input budget._",
        code: "render-file-truncated",
      });
    }

    lines.push("");
    if (fileContext.changedLines.length > 0) {
      lines.push(`Changed lines: ${summarizeLines(fileContext.changedLines)}`);
      lines.push("");
    }

    if (fileContext.astSymbols.length > 0) {
      lines.push("Changed AST symbols:");
      const renderedSymbols = shallow ? fileContext.astSymbols.slice(0, 5) : fileContext.astSymbols;
      if (renderedSymbols.length < fileContext.astSymbols.length) {
        degradations.push({
          code: "render-ast-symbol-omitted",
          count: fileContext.astSymbols.length - renderedSymbols.length,
        });
      }
      for (const symbol of renderedSymbols) {
        const heading = `#### ${symbol.kind} ${symbol.name} (${symbol.startLine}-${symbol.endLine})`;
        const renderedSymbol = truncateText(
          symbol.text,
          shallow ? MAX_QUICK_SYMBOL_CHARS : MAX_AST_SYMBOL_CHARS,
        );
        if (renderedSymbol.truncated) {
          degradations.push({ code: "render-ast-symbol-truncated", count: 1 });
        }
        const symbolText =
          heading + "\n" + fence(renderedSymbol.text, languageForPath(fileContext.file.path));
        pushExcerpt({
          text: symbol.truncated ? `${symbolText}\n_Symbol content truncated._` : symbolText,
          omission: "_Symbol excerpt omitted to fit the review input budget._",
          code: "render-ast-symbol-omitted",
        });
        lines.push("");
      }
    }

    if (fileContext.content.status === "skipped") {
      lines.push(`_File content skipped: ${fileContext.content.reason}._`);
    } else if (fileContext.content.status === "binary") {
      lines.push("_Binary file: raw contents not shown._");
    } else {
      const render = fileContext.content.render;
      switch (shallow && render === "nearby" ? "diff-only" : render) {
        case "nearby":
        case "full": {
          const renderedFile = shallow
            ? truncateText(fileContext.content.text, MAX_QUICK_FILE_CHARS)
            : { text: fileContext.content.text, truncated: false };
          if (renderedFile.truncated) {
            degradations.push({ code: "render-file-truncated", count: 1 });
          }
          const fileText =
            render === "nearby"
              ? "Nearby lines (numbered):\n" + fence(renderedFile.text)
              : fence(renderedFile.text, languageForPath(fileContext.file.path));
          if (render === "full" && pathsWithHiddenChanges.has(fileContext.file.path)) {
            // This copy is the only view of the change, so the input budget must not omit it.
            lines.push(fileText);
            break;
          }
          pushExcerpt({
            text: fileContext.content.truncated
              ? `${fileText}\n_File content truncated._`
              : fileText,
            omission: "_File content omitted to fit the review input budget._",
            code: "render-file-truncated",
          });
          break;
        }
        case "diff-only":
          lines.push(
            "_Full file content omitted because the diff already shows the changed hunks._",
          );
          break;
        case "ast-symbols":
          lines.push("_Full file content omitted because changed AST symbols are shown._");
          break;
      }
    }
    lines.push("");
  }

  if (!shallow && context.relatedFiles.length > 0) {
    lines.push("### Related Files");
    for (const related of context.relatedFiles) {
      lines.push(`#### ${related.path}`);
      lines.push(`Reason: ${related.reason}`);
      const relatedText = fence(related.content, languageForPath(related.path));
      pushExcerpt({
        text: related.truncated ? `${relatedText}\n_File content truncated._` : relatedText,
        omission: "_Related file omitted to fit the review input budget._",
        code: "related-file-truncated",
      });
      lines.push("");
    }
  }

  if (!shallow && context.references.length > 0) {
    lines.push("### Import references");
    lines.push(
      "Each location lists its indexed import bindings and matching terms. Binding summaries are not verbatim source. Selected locations include source excerpts.",
    );
    const locations = new Map<
      string,
      {
        path: string;
        line: number;
        terms: Set<string>;
        texts: Set<string>;
        snippets: Set<string>;
      }
    >();
    for (const reference of context.references) {
      for (const match of reference.matches) {
        const key = `${match.path}\0${match.line}`;
        let location = locations.get(key);
        if (!location) {
          location = {
            path: match.path,
            line: match.line,
            terms: new Set(),
            texts: new Set(),
            snippets: new Set(),
          };
          locations.set(key, location);
        }
        location.terms.add(reference.term);
        location.texts.add(match.text);
        if (match.snippet) location.snippets.add(match.snippet);
      }
    }
    for (const location of locations.values()) {
      lines.push(
        `- ${location.path}:${location.line}: ${[...location.texts].join("; ")} (Terms: ${[...location.terms].join(", ")})`,
      );
      for (const snippet of location.snippets) {
        pushExcerpt({
          text: fence(snippet, languageForPath(location.path)),
          omission: "_Reference excerpt omitted to fit the review input budget._",
          code: "render-reference-excerpt-omitted",
        });
      }
    }
    lines.push("");
  }

  if (options.maxChars !== undefined) {
    for (const code of fitSupplementalExcerpts(lines, excerpts, options.maxChars)) {
      degradations.push({ code, count: 1 });
    }
  }
  return { text: lines.join("\n").trim(), degradations };
}

/**
 * Omits supplemental excerpts in `OMISSION_ORDER`, largest first, until the context fits.
 * The diff and reference locations are never shortened, so they alone may still exceed it.
 */
function fitSupplementalExcerpts(
  lines: string[],
  excerpts: readonly PlacedExcerpt[],
  maxChars: number,
): ReviewContextDegradationCode[] {
  let length = lines.join("\n").length;
  const omitted: ReviewContextDegradationCode[] = [];
  const omissionOrder = [...excerpts].sort(
    (a, b) =>
      OMISSION_ORDER.indexOf(a.code) - OMISSION_ORDER.indexOf(b.code) ||
      b.text.length - a.text.length,
  );
  for (const excerpt of omissionOrder) {
    if (length <= maxChars) break;
    if (excerpt.text.length <= excerpt.omission.length) continue;
    length -= excerpt.text.length - excerpt.omission.length;
    lines[excerpt.line] = excerpt.omission;
    omitted.push(excerpt.code);
  }
  return omitted;
}

function summarizeLines(lines: number[]): string {
  const sortedLines = [...new Set(lines)].sort((a, b) => a - b);
  const firstLine = sortedLines[0];
  if (firstLine === undefined) {
    return "";
  }

  const ranges: string[] = [];
  let start = firstLine;
  let previous = firstLine;

  for (const line of sortedLines.slice(1)) {
    if (line === previous + 1) {
      previous = line;
      continue;
    }

    ranges.push(formatLineRange(start, previous));
    start = line;
    previous = line;
  }

  ranges.push(formatLineRange(start, previous));
  return ranges.join(", ");
}

function formatLineRange(start: number, end: number): string {
  return start === end ? String(start) : `${start}-${end}`;
}
