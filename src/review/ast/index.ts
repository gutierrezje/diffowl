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
  "imports" | "symbols" | "astSymbols" | "changedExports" | "changedLocals"
> {
  diagnostics?: string[];
  degradations: ReviewContextDegradation[];
}

export interface ParentEdits {
  added: Set<number>;
  removed: Map<number, string[]>;
}

export async function analyzeSource(
  path: string,
  content: string,
  addedLines: number[],
  removed: ReadonlyMap<number, string[]> = new Map(),
  parents?: ParentEdits[],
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
  const edits = { added, removed };
  const overlaps = (first: number, last: number, changes = edits) => {
    if (last < first) return false;
    if (changes.added.has(first)) return true;
    for (let line = first + 1; line <= last; line++) {
      if (changes.added.has(line) || changes.removed.has(line)) return true;
    }
    return false;
  };
  const span = (from: number, to: number) => {
    // Indentation-based grammars may include a final newline in the declaration.
    const text = content.slice(from, to).trimEnd();
    return {
      text,
      startLine: lineNumber(starts, from),
      endLine: lineNumber(starts, from + text.length - 1),
    };
  };
  const owners = new Map<number, Set<string>>();
  const priorPrefixes = new Map<string, Set<string>>();
  let changedExports: string[] | undefined;
  const targets = parsed.exportTargets;
  // A grammar needs parent text only to recover declarations missed by the result spans.
  let originals = parents ?? [edits];
  if (parents && !targets) {
    const declarations = new Set(parsed.declarations.map(({ from }) => lineNumber(starts, from)));
    const needsOwner = parsed.declarations.some(({ from, to }) => {
      const { startLine, endLine } = span(from, to);
      if (overlaps(startLine, endLine)) return false;
      if (removed.has(startLine)) return true;
      // Comments and whitespace can separate the last surviving statement from a deletion.
      for (let line = endLine + 1; line <= starts.length + 1; line++) {
        if (removed.has(line)) return true;
        if (declarations.has(line)) break;
      }
      return false;
    });
    if (!needsOwner) originals = [];
  }
  for (const parent of originals) {
    // A position without deleted text can locate an edit, but cannot recover an owner.
    const hasDeletions = Array.from(parent.removed.values()).some((lines) => lines.length);
    if (!hasDeletions && !(parent.added.size && targets !== undefined)) {
      changedExports = [];
      continue;
    }
    const original = await compareOriginal(
      content,
      parent.added,
      parent.removed,
      parse,
      parsed.declarations,
      owners,
      priorPrefixes,
    );
    if (original === "too-large" || original === "parse-failed") {
      changedExports = [];
      degradations.push(
        original === "too-large" ? { code: "changed-file-truncated", count: 1 } : parserFailure,
      );
    } else if (targets) {
      // A combined diff can carry forward bindings from either parent.
      changedExports ??= [
        ...new Set([...targets.keys(), ...(original.exportTargets?.keys() ?? [])]),
      ];
      changedExports = changedExports.filter(
        (name) => original.exportTargets?.get(name) !== targets.get(name),
      );
    }
  }

  const editedPrefixes = new Map<number, boolean>();
  const changedLocals = new Set<string>();
  for (const {
    name,
    kind,
    from,
    to,
    bindingFrom,
    sharedPrefix,
    moduleScope,
  } of parsed.declarations) {
    if (!added.size && !removed.size) break;
    const { startLine, endLine, text } = span(from, to);
    const first = sharedPrefix ? lineNumber(starts, sharedPrefix.from) : startLine;
    let edited = overlaps(startLine, endLine);
    if (!edited && sharedPrefix) {
      let prefixEdited = editedPrefixes.get(sharedPrefix.from);
      if (prefixEdited === undefined) {
        const bindingLine = lineNumber(starts, sharedPrefix.to);
        const inline = !!content.slice(starts[bindingLine - 1], sharedPrefix.to).trim();
        const changes = originals.length ? originals : [edits];
        prefixEdited = changes.every(
          (parent) =>
            !!parent.removed.get(first)?.length ||
            !!parent.removed.get(bindingLine)?.length ||
            overlaps(first, bindingLine - 1, parent) ||
            (inline && parent.added.has(bindingLine)),
        );
        editedPrefixes.set(sharedPrefix.from, prefixEdited);
      }
      // A single deletion anchor can contain several unrelated statements.
      edited = prefixEdited && !priorPrefixes.get(`${startLine}:${name}`)?.has(sharedPrefix.text);
    }
    const ownerLine = bindingFrom === undefined ? startLine : lineNumber(starts, bindingFrom);
    if (!edited && !owners.get(ownerLine)?.has(name)) continue;
    if (moduleScope) changedLocals.add(name);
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
    ...(changedLocals.size && { changedLocals: [...changedLocals] }),
    ...(changedExports?.length && { changedExports }),
  };
}

async function compareOriginal(
  content: string,
  added: Set<number>,
  removed: ReadonlyMap<number, string[]>,
  parse: (text: string) => Promise<ParsedSource | undefined>,
  currentDeclarations: ParsedSource["declarations"],
  owners: Map<number, Set<string>>,
  priorPrefixes: Map<string, Set<string>>,
) {
  const before: string[] = [];
  // Indexed by original line number. A removed line has no surviving position.
  const surviving = new Map<number, { anchor: number; deletedBefore: number }>();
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
      surviving.set(before.length, { anchor, deletedBefore: before.length - surviving.size - 1 });
    }
  }
  const original = before.join("\n");
  if (Buffer.byteLength(original) > MAX_CONTEXT_FILE_BYTES) return "too-large" as const;
  const parsed = await parse(original).catch(() => undefined);
  if (!parsed) return "parse-failed" as const;
  if (!deletedBytes) return parsed;
  const starts = lineStarts(original);
  const currentStarts = lineStarts(content);
  const currentBindings = new Map<string, number[]>();
  for (const { name, kind, from, bindingFrom } of currentDeclarations) {
    const key = `${kind}\0${name}`;
    const lines = currentBindings.get(key) ?? [];
    lines.push(lineNumber(currentStarts, bindingFrom ?? from));
    currentBindings.set(key, lines);
  }
  for (const { name, kind, from, to, bindingFrom, sharedPrefix } of parsed.declarations) {
    if (sharedPrefix) {
      const line = surviving.get(lineNumber(starts, from))?.anchor;
      if (line !== undefined) {
        const key = `${line}:${name}`;
        const prefixes = priorPrefixes.get(key) ?? new Set<string>();
        prefixes.add(sharedPrefix.text);
        priorPrefixes.set(key, prefixes);
      }
    }
    const start = lineNumber(starts, from);
    const last = lineNumber(starts, from + original.slice(from, to).trimEnd().length - 1);
    // A statement's boundaries can both survive a deletion inside its initializer.
    const left = surviving.get(start);
    const right = surviving.get(last);
    if (left && right && left.deletedBefore === right.deletedBefore) continue;
    // Match the surviving binding even when a list becomes a single declaration or vice versa.
    let first = bindingFrom === undefined ? start : lineNumber(starts, bindingFrom);
    while (first <= last && !surviving.has(first)) first++;
    if (first > last) continue;
    const { anchor: firstAnchor } = surviving.get(first)!;
    let lastSurvivor = last;
    while (!surviving.has(lastSurvivor)) lastSurvivor--;
    const lastAnchor = surviving.get(lastSurvivor)!.anchor;
    // A retained comment can precede the surviving binding after a decorator is removed.
    const anchor =
      currentBindings
        .get(`${kind}\0${name}`)
        ?.find((line) => line >= firstAnchor && line <= lastAnchor) ?? firstAnchor;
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
