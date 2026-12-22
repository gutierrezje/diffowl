import { posix } from "node:path";
import picomatch from "picomatch";
import { isTsModulePath } from "./ast/module-bindings.js";
import type { ReviewContextSource } from "./context-source.js";
import type { ChangedFileContext, RelatedFileContext } from "./context-types.js";
import { codeLanguageForPath, languageForPath } from "./language.js";
import { nearbyLines } from "./nearby.js";

const MAX_CANDIDATES = 48;
const MAX_CANDIDATE_BYTES = 128 * 1024;
const MAX_EXCERPTS = 4;
const MAX_EXCERPT_CHARS = 1_600;
const MAX_IDENTIFIERS = 64;
const IDENTIFIERS = /[\p{ID_Continue}$]+/gu;
// Quoted paths and angle-bracket includes can contain spaces and punctuation.
const PATH_TOKENS = /"([^"]*)"|'([^']*)'|`([^`]*)`|<([^<>]*)>|[\p{ID_Continue}.-]+/gu;
const BAZEL_ROOTS = ["MODULE.bazel", "WORKSPACE", "WORKSPACE.bazel", "REPO.bazel"];
const BAZEL_FILES = new Set(["BUILD", "BUILD.bazel"]);
const BUILD_FILES = new Set([...BAZEL_FILES, "CMakeLists.txt", "Makefile", "meson.build"]);

interface Directory {
  filenames: Set<string>;
  stems: Set<string>;
  declarations: Set<string>;
  extensions: Set<string>;
  identifiers: Set<string>;
  buildInputs: Set<string>;
  buildPaths: Set<string>;
  bazelRoot: string;
}

/** Treat textual matches as leads. Only the import index resolves references. */
export async function findRelatedExcerpts(
  source: ReviewContextSource,
  changed: ChangedFileContext[],
  changes: ReadonlyMap<string, { edits: string[] }>,
  include: (path: string) => boolean,
): Promise<{ excerpts: RelatedFileContext[]; omitted: number }> {
  if (!source.readCandidates) return { excerpts: [], omitted: 0 };
  const directories = new Map<string, Directory>();
  for (const { file, content, astSymbols } of changed) {
    if (file.status === "renamed" && include(file.oldPath))
      addSourcePath(directories, file.oldPath);
    if (file.status !== "deleted" && content.status !== "loaded") continue;
    const scope = addSourcePath(directories, file.path);
    if (!scope || file.status === "deleted") continue;
    for (const symbol of astSymbols) scope.declarations.add(symbol.name);
    collectIdentifiers(scope.identifiers, changes.get(file.path)?.edits ?? []);
  }
  if (!directories.size) return { excerpts: [], omitted: 0 };

  const select = (paths: Iterable<string>, hasPath: (path: string) => boolean) => {
    const preferred: string[] = [];
    const siblings: string[] = [];
    for (const path of paths) {
      const scope = directories.get(posix.dirname(path));
      if (!scope) continue;
      const { name, base, ext } = posix.parse(path);
      const build = BUILD_FILES.has(base);
      const sameStem = scope.stems.has(name) || scope.filenames.has(name) || scope.stems.has(base);
      const sibling =
        scope.filenames.size &&
        (sameStem || scope.extensions.has(ext) || codeLanguageForPath(path));
      if (!build && !sibling) continue;
      const group = build || sameStem ? preferred : siblings;
      if (group.length < MAX_CANDIDATES && include(path)) group.push(path);
    }
    // The nearest workspace marker need not itself be a review candidate.
    for (const path of preferred) {
      if (!BAZEL_FILES.has(posix.basename(path))) continue;
      const dir = posix.dirname(path);
      let root = dir;
      while (root !== "." && !BAZEL_ROOTS.some((marker) => hasPath(posix.join(root, marker)))) {
        root = posix.dirname(root);
      }
      directories.get(dir)!.bazelRoot = root;
    }
    return [...preferred, ...siblings].slice(0, MAX_CANDIDATES);
  };

  const matches = [];
  const signal = AbortSignal.timeout(2_000);
  for await (const result of source.readCandidates(select, MAX_CANDIDATE_BYTES, signal)) {
    if (result.status !== "loaded" || result.content.includes("\0")) continue;
    const scope = directories.get(posix.dirname(result.path))!;
    const match = matchExcerpt(result.path, result.content, scope);
    if (match) matches.push(match);
  }
  return {
    excerpts: matches
      .sort((a, b) => b.names - a.names || b.terms - a.terms)
      .slice(0, MAX_EXCERPTS)
      .map((match) => match.excerpt),
    omitted: Math.max(0, matches.length - MAX_EXCERPTS),
  };
}

// A deleted or renamed path can still appear in surviving source and build files.
function addSourcePath(directories: Map<string, Directory>, path: string) {
  if (isTsModulePath(path)) return;
  const { name, ext, base } = posix.parse(path);
  if (!ext || (languageForPath(path) && !codeLanguageForPath(path))) return;
  const dir = posix.dirname(path);
  for (let parent = dir; ; parent = posix.dirname(parent)) {
    let scope = directories.get(parent);
    if (!scope) {
      scope = {
        filenames: new Set(),
        stems: new Set(),
        declarations: new Set(),
        extensions: new Set(),
        identifiers: new Set(),
        buildInputs: new Set(),
        buildPaths: new Set(),
        bazelRoot: ".",
      };
      directories.set(parent, scope);
    }
    scope.buildInputs.add(base).add(name);
    scope.buildPaths.add(path).add(posix.join(dir, name));
    if (parent === dir) {
      scope.filenames.add(base);
      scope.stems.add(name);
      scope.extensions.add(ext);
    }
    if (parent === posix.dirname(parent)) break;
  }
  return directories.get(dir);
}

function collectIdentifiers(identifiers: Set<string>, edits: string[]) {
  // Prefer compound names so common keywords and short variables don't match.
  for (const line of edits) {
    if (identifiers.size >= MAX_IDENTIFIERS) return;
    for (const token of line.match(IDENTIFIERS) ?? []) {
      const word = compoundName(token);
      if (token.length < 8 || token.length > 80 || !/^\p{L}/u.test(word)) continue;
      if (/_\p{L}{2}|\p{Ll}\p{Lu}/u.test(word)) identifiers.add(word);
      if (identifiers.size >= MAX_IDENTIFIERS) return;
    }
  }
}

// A leading dollar can mark interpolation. Compare the underlying words
// for the two-name heuristic, keeping exact spellings for declarations.
function compoundName(token: string) {
  return token.startsWith("$") ? token.slice(1) : token;
}

function matchExcerpt(path: string, content: string, scope: Directory) {
  const matches = findMatches(path, content, scope);
  if (!matches.names.size && matches.terms.size < 2) return;
  const excerpt = nearbyLines(content, matches.anchors, MAX_EXCERPT_CHARS, 6);
  // On overflow the reason must still be backed by the lines the reviewer sees.
  const { names, terms } = excerpt.truncated ? findMatches(path, excerpt.text, scope) : matches;
  if (!names.size && terms.size < 2) return;
  const reason = names.size
    ? `Mentions ${[...names].slice(0, 3).join(", ")}`
    : `Shares identifiers with changed lines: ${[...terms].slice(0, 3).join(", ")}`;
  return {
    names: names.size,
    terms: terms.size,
    excerpt: { path, reason, content: excerpt.text, truncated: excerpt.truncated },
  };
}

function findMatches(path: string, content: string, scope: Directory) {
  const filename = posix.basename(path);
  const build = BUILD_FILES.has(filename);
  const bazel = BAZEL_FILES.has(filename);
  const filenames = build ? scope.buildInputs : scope.filenames;
  const names = new Set<string>();
  const terms = new Set<string>();
  const anchors: number[] = [];
  for (const [index, line] of content.split(/\r?\n/).entries()) {
    let hit = false;
    for (const [token, double, single, backtick, angle] of line.matchAll(PATH_TOKENS)) {
      let target = double ?? single ?? backtick ?? angle ?? token;
      if (bazel) {
        const label = double ?? single;
        if (!label) continue;
        const input = bazelInputPath(path, label, scope.bazelRoot);
        if (!input || !mentionsBuildInput(input, scope)) continue;
        target = input;
      }
      const base = target.slice(Math.max(target.lastIndexOf("/"), target.lastIndexOf("\\")) + 1);
      if (filenames.has(base)) {
        names.add(base);
        hit = true;
      }
    }
    if (!build) {
      for (const token of line.match(IDENTIFIERS) ?? []) {
        const word = compoundName(token);
        if (scope.declarations.has(token)) {
          names.add(token);
          hit = true;
        } else if (scope.identifiers.has(word)) {
          terms.add(word);
          hit = true;
        }
      }
    }
    if (hit) anchors.push(index + 1);
  }
  return { names, terms, anchors };
}

function mentionsBuildInput(input: string, scope: Directory) {
  if (scope.buildPaths.has(input)) return true;
  // Only a literal filename is a useful hint. Constrain directory wildcards
  // to simple path patterns from the snapshot, not general glob expressions.
  if (!input.includes("*") || !scope.buildInputs.has(posix.basename(input))) return false;
  if (input.length > 1024 || !/^[\p{ID_Continue}./* -]+$/u.test(input)) return false;
  const matches = picomatch(input, { dot: true, windows: false });
  for (const path of scope.buildPaths) {
    if (matches(path)) return true;
  }
  return false;
}

function bazelInputPath(path: string, label: string, root: string) {
  // //lib/widget is shorthand for //lib/widget:widget. A named repository is external.
  const qualified = /^@{0,2}\/\/([^:]*)(?::(.+))?$/.exec(label);
  if (qualified) {
    const [, pkg = "", target] = qualified;
    return posix.join(root, pkg, target ?? posix.basename(pkg));
  }
  if (label.startsWith("@") || label.startsWith("/")) return;
  return posix.join(posix.dirname(path), label.replace(/^:/, ""));
}
