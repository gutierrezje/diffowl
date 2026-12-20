import { MAX_AST_SYMBOL_CHARS, truncateText } from "../context-excerpts.js";
import type { ChangedFileContext, ReviewContextDegradationCode } from "../context-types.js";
import { codeLanguageForPath } from "../language.js";
import { grammars, parseWithGrammar } from "./lezer.js";
import { parseTypeScript } from "./typescript.js";
import type { ParsedSource } from "./types.js";

const MAX_AST_SYMBOLS = 20;
const MAX_SUMMARY_ITEMS = 30;
const MAX_IMPORT_CHARS = 500;

interface SourceAnalysis extends Pick<ChangedFileContext, "imports" | "symbols" | "astSymbols"> {
  diagnostics?: string[];
  degradationCode?: ReviewContextDegradationCode;
}

export async function analyzeSource(
  path: string,
  content: string,
  changedLines: number[],
): Promise<SourceAnalysis> {
  const language = codeLanguageForPath(path);
  const empty: SourceAnalysis = { imports: [], symbols: [], astSymbols: [] };
  if (!language) return empty;
  const grammar = grammars.get(language);
  const typescript = language === "ts" || language === "js";

  if (!grammar && !typescript) {
    // No parser is expected for these files. The complete diff still counts for coverage.
    if (changedLines.length) {
      empty.diagnostics = [`No syntax parser for ${language}. Using diff and file context.`];
    }
    return empty;
  }

  let parsed: ParsedSource | undefined;
  try {
    parsed = grammar ? await parseWithGrammar(content, grammar) : parseTypeScript(path, content);
  } catch {
    // A failed parser must not take down the review or silently earn complete coverage.
  }
  if (!parsed) {
    return {
      ...empty,
      diagnostics: [`Syntax parser unavailable for ${path}. Using diff and file context.`],
      degradationCode: typescript ? "typescript-ast-unavailable" : "ast-parser-unavailable",
    };
  }

  const imports = parsed.imports
    .slice(0, MAX_SUMMARY_ITEMS)
    .map((statement) =>
      statement.length > MAX_IMPORT_CHARS ? statement.slice(0, MAX_IMPORT_CHARS) + "…" : statement,
    );
  const astSymbols: SourceAnalysis["astSymbols"] = [];
  const changed = new Set(changedLines);
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\n") starts.push(i + 1);
  }

  for (const { name, kind, from, to } of parsed.declarations) {
    if (astSymbols.length >= MAX_AST_SYMBOLS || !changed.size) break;
    const startLine = lineNumber(starts, from);
    // Indentation-based grammars may include a final newline in the declaration.
    const text = content.slice(from, to).trimEnd();
    const endLine = lineNumber(starts, from + text.length - 1);
    let line = startLine;
    while (line <= endLine && !changed.has(line)) line++;
    if (line > endLine) continue;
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
  for (const declaration of parsed.declarations) {
    if (names.size >= MAX_SUMMARY_ITEMS) break;
    names.add(declaration.name);
  }
  return { imports, symbols: [...names], astSymbols };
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
