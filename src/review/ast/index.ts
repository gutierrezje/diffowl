import { MAX_AST_SYMBOL_CHARS, MAX_CONTEXT_FILE_BYTES, truncateText } from "../context-excerpts.js";
import type { ChangedFileContext, ReviewContextDegradation } from "../context-types.js";
import { codeLanguageForPath } from "../language.js";
import { grammars, parseWithGrammar } from "./lezer.js";
import { parseTypeScript } from "./typescript.js";
import type { ParsedSource } from "./types.js";

const MAX_AST_SYMBOLS = 20;
const MAX_SUMMARY_ITEMS = 30;
const MAX_IMPORT_CHARS = 500;

interface SourceAnalysis extends Pick<
  ChangedFileContext,
  "imports" | "symbols" | "astSymbols" | "changedExports"
> {
  diagnostics?: string[];
  degradations: ReviewContextDegradation[];
}

export async function analyzeSource(
  path: string,
  content: string,
  addedLines: number[],
  removed: ReadonlyMap<number, string[]> = new Map(),
): Promise<SourceAnalysis> {
  const language = codeLanguageForPath(path);
  const empty: SourceAnalysis = { imports: [], symbols: [], astSymbols: [], degradations: [] };
  if (!language) return empty;
  const grammar = grammars.get(language);
  const typescript = language === "ts" || language === "js";

  if (!grammar && !typescript) {
    // No parser is expected for these files. The complete diff still counts for coverage.
    if (addedLines.length || removed.size) {
      empty.diagnostics = [`No syntax parser for ${language}. Using diff and file context.`];
    }
    return empty;
  }

  const parse = async (text: string) =>
    grammar ? parseWithGrammar(text, grammar) : parseTypeScript(path, text);
  const parserFailure: ReviewContextDegradation = {
    code: typescript ? "typescript-ast-unavailable" : "ast-parser-unavailable",
    count: 1,
  };
  let parsed: ParsedSource | undefined;
  try {
    parsed = await parse(content);
  } catch {
    // A failed parser must not take down the review or silently earn complete coverage.
  }
  if (!parsed) {
    return {
      ...empty,
      diagnostics: [`Syntax parser unavailable for ${path}. Using diff and file context.`],
      degradations: [parserFailure],
    };
  }

  let truncatedEntries = Math.max(0, parsed.imports.length - MAX_SUMMARY_ITEMS);
  const imports = parsed.imports.slice(0, MAX_SUMMARY_ITEMS).map((statement) => {
    if (statement.length <= MAX_IMPORT_CHARS) return statement;
    truncatedEntries++;
    return statement.slice(0, MAX_IMPORT_CHARS) + "…";
  });
  const astSymbols: SourceAnalysis["astSymbols"] = [];
  let omittedSymbols = 0;
  const added = new Set(addedLines);
  const starts = lineStarts(content);
  const degradations: ReviewContextDegradation[] = [];
  const owners = new Map<number, Set<string>>();
  const changedExports: string[] = [];
  if (removed.size || (added.size && parsed.exportTargets?.size)) {
    const original = await compareOriginal(content, added, removed, parse, owners);
    if (original === "too-large") {
      degradations.push({ code: "changed-file-truncated", count: 1 });
    } else if (original === "parse-failed") {
      degradations.push(parserFailure);
    } else if (original && parsed.exportTargets) {
      const names = new Set([
        ...parsed.exportTargets.keys(),
        ...(original.exportTargets?.keys() ?? []),
      ]);
      for (const name of names) {
        if (original.exportTargets?.get(name) !== parsed.exportTargets.get(name))
          changedExports.push(name);
      }
    }
  }
  const overlaps = (first: number, last: number) => {
    if (last < first) return false;
    if (added.has(first)) return true;
    for (let line = first + 1; line <= last; line++) {
      if (added.has(line) || removed.has(line)) return true;
    }
    return false;
  };

  for (const { name, kind, from, to, sharedPrefix } of parsed.declarations) {
    if (!added.size && !removed.size) break;
    const startLine = lineNumber(starts, from);
    // Indentation-based grammars may include a final newline in the declaration.
    const text = content.slice(from, to).trimEnd();
    const endLine = lineNumber(starts, from + text.length - 1);
    const first = sharedPrefix ? lineNumber(starts, sharedPrefix.from) : startLine;
    let edited = overlaps(startLine, endLine);
    if (!edited && sharedPrefix) {
      const bindingLine = lineNumber(starts, sharedPrefix.to);
      // The first initializer can change on the same line as an unchanged shared prefix.
      const prefix = content.slice(starts[bindingLine - 1], sharedPrefix.to);
      edited =
        overlaps(first, bindingLine - 1) ||
        (added.has(bindingLine) &&
          !!prefix.trim() &&
          !removed.get(bindingLine)?.[0]?.startsWith(prefix));
    }
    if (!edited && !owners.get(first)?.has(name)) continue;
    if (astSymbols.length >= MAX_AST_SYMBOLS) {
      omittedSymbols++;
      continue;
    }
    astSymbols.push({
      name,
      kind,
      startLine,
      endLine,
      ...truncateText(text, MAX_AST_SYMBOL_CHARS),
    });
  }
  // Keep changed names visible even in files with a long preamble.
  const names = new Set(astSymbols.map((symbol) => symbol.name));
  for (const declaration of parsed.declarations) names.add(declaration.name);
  const symbols = [...names].slice(0, MAX_SUMMARY_ITEMS);
  truncatedEntries += names.size - symbols.length;

  if (truncatedEntries > 0) {
    degradations.push({ code: "file-outline-truncated", count: truncatedEntries });
  }
  if (omittedSymbols > 0) {
    degradations.push({ code: "ast-symbol-omitted", count: omittedSymbols });
  }
  const truncatedSymbols = astSymbols.filter((symbol) => symbol.truncated).length;
  if (truncatedSymbols > 0) {
    degradations.push({ code: "ast-symbol-truncated", count: truncatedSymbols });
  }
  return {
    imports,
    symbols,
    astSymbols,
    degradations,
    ...(changedExports.length && { changedExports }),
  };
}

async function compareOriginal(
  content: string,
  added: Set<number>,
  removed: ReadonlyMap<number, string[]>,
  parse: (text: string) => Promise<ParsedSource | undefined>,
  owners: Map<number, Set<string>>,
) {
  const before: string[] = [];
  // Indexed by original line number. A removed line has no surviving position.
  const surviving = new Map<number, number>();
  let deletedBytes = 0;
  for (const [index, text] of content.split("\n").entries()) {
    const anchor = index + 1;
    const deleted = removed.get(anchor);
    if (deleted) {
      for (const line of deleted) {
        deletedBytes += Buffer.byteLength(line) + 1;
        if (deletedBytes > MAX_CONTEXT_FILE_BYTES) return "too-large" as const;
        before.push(line);
      }
    }
    if (!added.has(anchor)) {
      before.push(text);
      surviving.set(before.length, anchor);
    }
  }
  // Combined hunks supply deletion positions only. Added exports are still
  // comparable against the surviving lines even when no removed text is known.
  if (!deletedBytes && !added.size) return;
  const original = before.join("\n");
  if (Buffer.byteLength(original) > MAX_CONTEXT_FILE_BYTES) return "too-large" as const;
  const parsed = await parse(original).catch(() => undefined);
  if (!parsed) return "parse-failed" as const;
  if (!deletedBytes) return parsed;
  const starts = lineStarts(original);
  for (const { name, from, to, sharedPrefix } of parsed.declarations) {
    let first = lineNumber(starts, sharedPrefix?.from ?? from);
    const last = lineNumber(starts, from + original.slice(from, to).trimEnd().length - 1);
    if (surviving.has(first) && surviving.has(last)) continue;
    while (first <= last && !surviving.has(first)) first++;
    if (first > last) continue;
    const anchor = surviving.get(first)!;
    const names = owners.get(anchor) ?? new Set<string>();
    names.add(name);
    owners.set(anchor, names);
  }
  return parsed;
}

function lineStarts(content: string) {
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineNumber(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle]! <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}
