import { createHash } from "node:crypto";

// Git can abbreviate object IDs in patch headers in both repository formats.
export const emptyBlobIds = ["sha1", "sha256"].map((format) =>
  createHash(format).update("blob 0\0").digest("hex"),
);

export interface DiffResult {
  files: DiffFile[];
  raw: string;
  summary: string;
  /** Sections parsed from raw, including their exact patch text and result-line numbers. */
  patches?: DiffPatch[];
  diagnostics?: string[];
}

interface DiffFileBase {
  path: string;
  additions: number;
  deletions: number;
}

export type DiffFile =
  | (DiffFileBase & { status: "added" | "modified" | "deleted" })
  | (DiffFileBase & { status: "renamed" | "copied"; oldPath: string });

export interface DiffPatch {
  file: DiffFile;
  raw: string;
  changedLines: number[];
  destinationMode?: string;
  /** A textconv driver changed how Git printed this patch. */
  converted?: true;
}

export function parseDiff(
  raw: string,
  diagnostics: string[] = [],
  confirmedEmptyId?: string,
): DiffResult {
  // Git collection supplies diagnostics when the output buffer was truncated.
  const patches = parseDiffPatches(raw, { truncated: diagnostics.length > 0, confirmedEmptyId });
  const files = patches.map((patch) => patch.file);
  const summary = files
    .map((file) => {
      const path =
        file.status === "renamed" || file.status === "copied"
          ? `${file.oldPath} -> ${file.path}`
          : file.path;
      return `${statusSymbol(file.status)} ${path} (+${file.additions}/-${file.deletions})`;
    })
    .join("\n");
  const result: DiffResult = { files, raw, summary, patches };
  if (diagnostics.length > 0) result.diagnostics = diagnostics;
  return result;
}

/** Git's header can be ambiguous when a path contains spaces. Extended headers identify renames. */
export function parseDiffPatches(
  raw: string,
  {
    truncated = false,
    confirmedEmptyId,
  }: { truncated?: boolean; confirmedEmptyId?: string | undefined } = {},
): DiffPatch[] {
  // Git separates patch lines with LF. Other line separators can occur inside file content.
  const headers = [...raw.matchAll(/(?:^|\n)diff --(?:git |cc |combined )/g)].map(
    (header) => header.index + (header[0].startsWith("\n") ? 1 : 0),
  );
  const patches: DiffPatch[] = [];
  for (const [index, start] of headers.entries()) {
    const end = headers[index + 1] ?? raw.length;
    const section = raw.slice(start, end);
    const previous = patches[patches.length - 1];
    const patch = parsePatch(
      section,
      truncated && index === headers.length - 1,
      previous?.file,
      confirmedEmptyId,
    );
    if (!patch) continue;
    // Git represents a file type change as a deletion followed by an addition for the same path.
    if (
      previous?.file.path === patch.file.path &&
      previous.file.status === "deleted" &&
      patch.file.status === "added"
    ) {
      patch.raw = previous.raw + patch.raw;
      patch.file = {
        path: patch.file.path,
        status: "modified",
        additions: previous.file.additions + patch.file.additions,
        deletions: previous.file.deletions + patch.file.deletions,
      };
      patches[patches.length - 1] = patch;
    } else {
      patches.push(patch);
    }
  }
  return patches;
}

/**
 * Whether the patch may not show the whole change. A textconv driver can drop or rewrite lines,
 * and a `-diff` attribute makes Git report different contents without printing hunks. Git prints
 * an index line only when the contents differ. Every line inside a hunk has a prefix, so file
 * content cannot imitate these headers. A file type change has two sections.
 */
export function hidesChange(patch: DiffPatch): boolean {
  if (patch.converted) return true;
  return patch.raw
    .split(/\n(?=diff --)/)
    .some((section) => section.includes("\nindex ") && !section.includes("\n@@"));
}

function parsePatch(
  raw: string,
  truncated: boolean,
  previous?: DiffFile,
  confirmedEmptyId?: string,
): DiffPatch | null {
  const lines = raw.split("\n");
  // A buffer limit can cut any line, including a rename or copy destination.
  if (truncated) {
    const fragment = lines.pop();
    // Even an incomplete next header terminates this section. "di" alone
    // could still be the start of a dissimilarity index.
    if (fragment?.startsWith("dif")) truncated = false;
    raw = raw.slice(0, raw.lastIndexOf("\n") + 1);
  }
  if (lines.length === 0) return null;
  const header = lines[0] ?? "";
  const gitPaths = parseGitDiffLine(header);
  const combinedPath = parseCombinedDiffLine(header);
  if (!gitPaths && combinedPath === null) {
    throw new Error(`Cannot parse Git diff header: ${header}`);
  }

  let sourcePath = gitPaths?.pathA ?? combinedPath!;
  let path = gitPaths?.pathB ?? combinedPath!;
  let status: DiffFile["status"] = "modified";
  let additions = 0;
  let deletions = 0;
  const changedLines: number[] = [];
  let newLine: number | undefined;
  let combinedParents: number | undefined;
  let destinationMode: string | undefined;
  let hasMetadataChange = false;
  let hasSourcePath = false;
  let hasDestinationPath = false;

  for (const rawLine of lines.slice(1)) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      combinedParents = undefined;
      continue;
    }
    const combinedHunk = line.match(/^(@{3,}) (?:-\d+(?:,\d+)? )+\+(\d+)(?:,\d+)? \1/);
    if (combinedHunk) {
      newLine = Number(combinedHunk[2]);
      combinedParents = combinedHunk[1]!.length - 1;
      continue;
    }

    // Interpret headers only outside a hunk. A changed line can itself start with "+++" or "---".
    if (newLine === undefined) {
      // A mode pair can precede a rename. An index confirms the path. For
      // creations and deletions, only an empty blob needs no hunk or binary marker.
      if (truncated && line.startsWith("index ")) {
        if (status === "added" || status === "deleted") {
          const ids = line.slice(6).split("..");
          const blob = ids[status === "added" ? 1 : 0];
          hasMetadataChange = !!blob && (emptyBlobIds.includes(blob) || blob === confirmedEmptyId);
        } else {
          hasMetadataChange = !!destinationMode;
        }
      }
      if (line.startsWith("Binary files ")) hasMetadataChange = true;
      const mode =
        line.match(/^index [0-9a-f]+\.\.[0-9a-f]+ (\d{6})$/)?.[1] ??
        line.match(/^(?:new file mode|new mode) (\d{6})$/)?.[1];
      if (mode) destinationMode = mode;
      if (line.startsWith("new file mode ") || line === "--- /dev/null") status = "added";
      else if (line.startsWith("deleted file mode ") || line === "+++ /dev/null")
        status = "deleted";
      else {
        const move = line.match(/^(rename|copy) (from|to) (.*)$/s);
        if (!move) continue;
        status = move[1] === "rename" ? "renamed" : "copied";
        if (move[2] === "from") {
          sourcePath = unescapePath(move[3]!);
          hasSourcePath = true;
        } else {
          path = unescapePath(move[3]!);
          hasDestinationPath = true;
        }
      }
      continue;
    }

    if (combinedParents !== undefined) {
      const prefix = line.slice(0, combinedParents);
      if (prefix.length !== combinedParents || !/^[ +-]+$/.test(prefix)) continue;
      if (prefix.includes("+")) {
        additions++;
        changedLines.push(newLine++);
      } else if (prefix.includes("-")) {
        deletions++;
      } else {
        newLine++;
      }
      continue;
    }

    if (line.startsWith("+")) {
      additions++;
      changedLines.push(newLine++);
    } else if (line.startsWith("-")) {
      deletions++;
    } else if (line.startsWith(" ") || line === "") {
      // diff.suppressBlankEmpty can omit the context prefix on empty lines.
      newLine++;
    }
  }

  if (truncated) {
    // An index or creation/deletion header alone is not a patch. A creation
    // after a same-path deletion does establish a change of file type.
    if (status === "renamed" || status === "copied") {
      if (!hasSourcePath || !hasDestinationPath) return null;
    } else {
      if (sourcePath !== path) return null;
      const typeChange =
        status === "added" && previous?.status === "deleted" && previous.path === path;
      if (!typeChange && !hasMetadataChange && additions === 0 && deletions === 0) return null;
    }
  }

  const file: DiffFile =
    status === "renamed" || status === "copied"
      ? { path, oldPath: sourcePath, status, additions, deletions }
      : { path, status, additions, deletions };
  return destinationMode
    ? { file, raw, changedLines, destinationMode }
    : { file, raw, changedLines };
}

export function parseGitDiffLine(line: string): { pathA: string; pathB: string } | null {
  const cleanLine = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!cleanLine.startsWith("diff --git ")) return null;
  const content = cleanLine.slice("diff --git ".length);
  let first: string;
  let second: string;

  if (content.startsWith('"')) {
    const end = quotedPathEnd(content);
    if (end === -1 || content[end] !== " ") return null;
    first = content.slice(0, end);
    second = content.slice(end + 1);
  } else {
    // Git quotes paths containing a literal quote, so a quoted second path has an unambiguous start.
    const quotedSecond = content.indexOf(' "');
    if (quotedSecond !== -1) {
      first = content.slice(0, quotedSecond);
      second = content.slice(quotedSecond + 1);
    } else {
      // Spaces are unquoted in Git headers. Prefer the split that names the same file on both
      // sides. For a rename or copy, the extended headers supply the authoritative paths.
      const middle = (content.length - 1) / 2;
      const middlePaths =
        content[middle] === " "
          ? stripGitPrefixes(content.slice(0, middle), content.slice(middle + 1))
          : null;
      const prefixedSplit = content.search(/ [abciow]\//);
      const split =
        middlePaths && middlePaths.pathA === middlePaths.pathB
          ? middle
          : prefixedSplit !== -1
            ? prefixedSplit
            : content.indexOf(" ");
      if (split === -1) return null;
      first = content.slice(0, split);
      second = content.slice(split + 1);
    }
  }
  if (
    first === "" ||
    second === "" ||
    (second.startsWith('"') && quotedPathEnd(second) !== second.length)
  ) {
    return null;
  }
  return stripGitPrefixes(unescapePath(first), unescapePath(second));
}

function stripGitPrefixes(pathA: string, pathB: string) {
  const prefixA = pathA.match(/^([abciow])\//)?.[1];
  const prefixB = pathB.match(/^([abciow])\//)?.[1];
  if (prefixA && prefixB && prefixA !== prefixB) {
    return { pathA: pathA.slice(2), pathB: pathB.slice(2) };
  }
  return { pathA, pathB };
}

/** Returns the offset immediately after the closing quote, or -1 for an incomplete path. */
function quotedPathEnd(content: string): number {
  for (let index = 1; index < content.length; index++) {
    if (content[index] === "\\") index++;
    else if (content[index] === '"') return index + 1;
  }
  return -1;
}

export function parseCombinedDiffLine(line: string): string | null {
  const cleanLine = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (cleanLine.startsWith("diff --cc ")) return unescapePath(cleanLine.slice("diff --cc ".length));
  if (cleanLine.startsWith("diff --combined ")) {
    return unescapePath(cleanLine.slice("diff --combined ".length));
  }
  return null;
}

export function unescapePath(content: string, strictUtf8 = false): string {
  if (content.startsWith('"') && content.endsWith('"')) {
    return decodeGitQuotedPath(content.slice(1, -1), strictUtf8);
  }
  return content;
}

function decodeGitQuotedPath(content: string, strictUtf8: boolean): string {
  const escapes = new Map([
    ['"', '"'],
    ["\\", "\\"],
    ["a", "\x07"],
    ["b", "\b"],
    ["t", "\t"],
    ["n", "\n"],
    ["v", "\v"],
    ["f", "\f"],
    ["r", "\r"],
  ]);
  let path = "";
  let index = 0;
  while (index < content.length) {
    if (content[index] !== "\\" || index + 1 >= content.length) {
      path += content[index] ?? "";
      index++;
      continue;
    }
    const bytes: number[] = [];
    while (content[index] === "\\" && /^[0-7]{3}/.test(content.slice(index + 1, index + 4))) {
      bytes.push(Number.parseInt(content.slice(index + 1, index + 4), 8));
      index += 4;
    }
    if (bytes.length > 0) {
      const encoded = Buffer.from(bytes);
      path += strictUtf8
        ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(encoded)
        : encoded.toString("utf-8");
      continue;
    }
    path += escapes.get(content[index + 1] ?? "") ?? content[index + 1] ?? "";
    index += 2;
  }
  return path;
}

function statusSymbol(status: DiffFile["status"]): string {
  switch (status) {
    case "added":
      return "+";
    case "deleted":
      return "-";
    case "renamed":
      return ">";
    case "copied":
      return "=";
    case "modified":
      return "~";
  }
}
