import { MAX_AST_SYMBOL_CHARS, MAX_CONTEXT_FILE_BYTES, truncateText } from "../context-excerpts.js";
import type { ChangedFileContext, ReviewContextDegradation } from "../context-types.js";
import { codeLanguageForPath } from "../language.js";
import { grammars, parseWithGrammar } from "./lezer.js";
import { parseTypeScript } from "./typescript.js";
import type { ParsedSource } from "./types.js";

const MAX_AST_SYMBOLS = 20;
const MAX_SUMMARY_ITEMS = 30;
const MAX_IMPORT_CHARS = 500;

interface SourceAnalysis extends Pick<ChangedFileContext, "imports" | "symbols" | "astSymbols"> {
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
      degradations: [
        { code: typescript ? "typescript-ast-unavailable" : "ast-parser-unavailable", count: 1 },
      ],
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
  let prefixes: Map<number, string> | undefined;

  for (const { name, kind, from, to } of parsed.declarations) {
    if (!added.size && !removed.size) break;
    const startLine = lineNumber(starts, from);
    // Indentation-based grammars may include a final newline in the declaration.
    const text = content.slice(from, to).trimEnd();
    const endLine = lineNumber(starts, from + text.length - 1);
    // A deletion just before a declaration can remove its modifier or an
    // unrelated preceding declaration. Consult the original only in this case.
    if (!added.has(startLine) && removed.get(startLine)?.length) {
      prefixes ??= await removedPrefixes(content, added, removed, parse);
    }
    let line =
      added.has(startLine) || prefixes?.get(startLine) === name ? startLine : startLine + 1;
    while (line <= endLine && !added.has(line) && !removed.has(line)) line++;
    if (line > endLine) continue;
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

  const degradations: ReviewContextDegradation[] = [];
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
  return { imports, symbols, astSymbols, degradations };
}

async function removedPrefixes(
  content: string,
  added: Set<number>,
  removed: ReadonlyMap<number, string[]>,
  parse: (text: string) => Promise<ParsedSource | undefined>,
) {
  const prefixes = new Map<number, string>();
  const before: string[] = [];
  let deletedBytes = 0;
  const boundaries = new Map<number, { anchor: number; lastRemoved: number }>();
  for (const [index, text] of content.split("\n").entries()) {
    const anchor = index + 1;
    const deleted = removed.get(anchor);
    if (deleted) {
      const boundary = { anchor, lastRemoved: before.length + deleted.length };
      for (const line of deleted) {
        deletedBytes += Buffer.byteLength(line) + 1;
        if (deletedBytes > MAX_CONTEXT_FILE_BYTES) return prefixes;
        before.push(line);
        if (!added.has(anchor)) boundaries.set(before.length, boundary);
      }
    }
    if (!added.has(anchor)) before.push(text);
  }
  const original = before.join("\n");
  if (Buffer.byteLength(original) > MAX_CONTEXT_FILE_BYTES) return prefixes;
  const parsed = await parse(original).catch(() => undefined);
  if (!parsed) return prefixes;
  const starts = lineStarts(original);
  for (const { name, from, to } of parsed.declarations) {
    const boundary = boundaries.get(lineNumber(starts, from));
    if (boundary && lineNumber(starts, to - 1) > boundary.lastRemoved) {
      prefixes.set(boundary.anchor, name);
    }
  }
  return prefixes;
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
