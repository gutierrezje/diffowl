import { execa } from "execa";
import { normalizeFingerprintText } from "../state/fingerprint.js";

interface BranchTarget {
  base_commit: string;
  merge_base_commit: string;
  head_commit: string;
}

interface ReportedFinding {
  id: string;
  file: string;
  evidence: string | null;
  headCommit: string;
}

/**
 * How much of the reviewed change to a file a branch must still make to count as a rewrite of it.
 * Unrelated branches share a few generic lines, such as `break;`; a rewrite keeps most of them.
 */
const REWRITE_SHARE = 0.5;

/**
 * Decides whether what a review reported still applies to a branch after an amend, rebase, or
 * squash replaced the commit it reviewed. All worktrees share the review state, so the reviewed
 * commit can just as well belong to another branch. Only content can tell the two apart.
 */
export function matchRewrittenHistory(cwd: string, target: BranchTarget) {
  const { base_commit: base, merge_base_commit: mergeBase, head_commit: head } = target;
  const readCode = memoize(async (name: string) => {
    const content = await readObject(cwd, name);
    return content === null ? null : compactCode(content);
  });
  const hasCommit = memoize(
    async (commit: string) => (await readObject(cwd, `${commit}^{commit}`)) !== null,
  );
  const readRenames = memoize((from: string) => listRenames(cwd, from, head));
  const readReviewedBase = memoize((commit: string) => findMergeBase(cwd, base, commit));
  const readBranchLines = memoize((paths: string) =>
    readChangedLines(cwd, mergeBase, head, paths.split("\0")),
  );

  async function stillFlags({ file, evidence, headCommit: reviewed }: ReportedFinding) {
    const quote = compactCode(evidence ?? "");
    const hasQuote = async (commit: string, path: string) =>
      quote !== "" && ((await readCode(`${commit}:${path}`))?.includes(quote) ?? false);

    const reviewedExists = await hasCommit(reviewed);
    const renamed =
      reviewedExists && (await readCode(`${head}:${file}`)) === null
        ? (await readRenames(reviewed)).get(file)
        : undefined;
    const path = renamed ?? file;

    // The branch itself adds the flagged code, whichever commit the review read it from.
    const quoted = await hasQuote(head, path);
    if (quoted && !(await hasQuote(mergeBase, file)) && !(await hasQuote(mergeBase, path)))
      return true;

    // The quote alone cannot place the finding: the base has that code too, or the review
    // quoted removed or abridged lines. Look for the reviewed change to the file instead.
    if (!reviewedExists || (!quoted && (await hasQuote(reviewed, file)))) return false;
    const reviewedBase = await readReviewedBase(reviewed);
    if (reviewedBase === null) return false;
    const share = sharedPart(
      await readChangedLines(cwd, reviewedBase, reviewed, [file]),
      await readBranchLines(`${file}\0${path}`),
    );
    return share >= REWRITE_SHARE;
  }

  return {
    /** Each finding once, in order, if its flagged code or change is still part of the branch. */
    async selectFindings<T extends ReportedFinding>(findings: T[]): Promise<T[]> {
      if (findings.length === 0) return [];
      const changed = await listChangedPaths(cwd, mergeBase, head);
      if (changed.size === 0) return [];
      // Most unresolved findings belong to other work. Skip files the branch leaves alone, but
      // keep the missing ones, which a rewrite can have renamed.
      const missing = await listMissingPaths(
        cwd,
        head,
        findings.map(({ file }) => file),
      );
      const selected = new Map<string, T>();
      for (const finding of findings) {
        if (selected.has(finding.id)) continue;
        if (!changed.has(finding.file) && !missing.has(finding.file)) continue;
        if (await stillFlags(finding)) selected.set(finding.id, finding);
      }
      return [...selected.values()];
    },

    /** For concerns that quoted no code: whether the branch still makes all of that change. */
    async keepsWholeChange(from: string, reviewed: string): Promise<boolean> {
      if (!(await hasCommit(reviewed))) return false;
      const share = sharedPart(
        await readChangedLines(cwd, from, reviewed),
        await readChangedLines(cwd, mergeBase, head),
      );
      return share === 1;
    },
  };
}

function memoize<T>(read: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const results = new Map<string, Promise<T>>();
  return (key) => {
    const result = results.get(key) ?? read(key);
    results.set(key, result);
    return result;
  };
}

/** The part of the reviewed lines that the branch changes too, from 0 to 1. */
function sharedPart(reviewed: Set<string>, branch: Set<string>): number {
  if (reviewed.size === 0) return 0;
  return [...reviewed].filter((line) => branch.has(line)).length / reviewed.size;
}

/** Ignores what a formatter changes: whitespace, line breaks, and trailing commas. */
function compactCode(text: string): string {
  return normalizeFingerprintText(text)
    .replaceAll(" ", "")
    .replace(/,(?=[)\]}>])/g, "");
}

/** The object's content, or null when Git does not have it. Other read failures throw. */
async function readObject(cwd: string, name: string): Promise<string | null> {
  const { stdout } = await execa("git", ["cat-file", "--batch"], { cwd, input: `${name}\n` });
  const header = stdout.split("\n", 1)[0]!;
  return header.endsWith(" missing") ? null : stdout.slice(header.length + 1);
}

async function findMergeBase(cwd: string, base: string, commit: string): Promise<string | null> {
  const result = await execa("git", ["merge-base", base, commit], { cwd, reject: false });
  if (result.exitCode === 0) return result.stdout.trim();
  if (result.exitCode === 1) return null;
  throw new Error(`git merge-base failed: ${result.stderr}`.trim());
}

async function listChangedPaths(cwd: string, from: string, to: string): Promise<Set<string>> {
  const { stdout } = await execa(
    "git",
    ["diff", "--name-only", "-z", "--no-renames", "--no-relative", from, to],
    { cwd },
  );
  return new Set(stdout.split("\0").filter(Boolean));
}

async function listMissingPaths(
  cwd: string,
  commit: string,
  paths: string[],
): Promise<Set<string>> {
  const names = [...new Set(paths)].map((path) => `${commit}:${path}`);
  const { stdout } = await execa("git", ["cat-file", "--batch-check"], {
    cwd,
    input: `${names.join("\n")}\n`,
  });
  return new Set(
    stdout
      .split("\n")
      .filter((line) => line.endsWith(" missing"))
      .map((line) => line.slice(commit.length + 1, -" missing".length)),
  );
}

async function listRenames(cwd: string, from: string, to: string): Promise<Map<string, string>> {
  const { stdout } = await execa(
    "git",
    ["diff", "--name-status", "-z", "-M", "--diff-filter=R", "--no-relative", from, to],
    { cwd },
  );
  // Each rename is three fields: the similarity score, the old path, and the new path.
  const fields = stdout.split("\0");
  const renames = new Map<string, string>();
  for (let index = 0; index + 2 < fields.length; index += 3)
    renames.set(fields[index + 1]!, fields[index + 2]!);
  return renames;
}

/** Added and removed lines, each with its sign. Lines without a word or number identify nothing. */
async function readChangedLines(
  cwd: string,
  from: string,
  to: string,
  paths: string[] = [],
): Promise<Set<string>> {
  const { stdout } = await execa(
    "git",
    [
      "--no-literal-pathspecs",
      "diff",
      "--text",
      "--unified=0",
      "-M",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-relative",
      from,
      to,
      "--",
      ...paths.map((path) => `:(top,literal)${path}`),
    ],
    { cwd },
  );
  const lines = new Set<string>();
  let inHunk = false;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && /^[+-].*[\p{L}\p{N}]/u.test(line)) {
      lines.add(line[0] + compactCode(line.slice(1)));
    }
  }
  return lines;
}
