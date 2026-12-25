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
  fromCommit: string | null;
}

/**
 * How much of the reviewed change around a quote a branch must still make to count as a rewrite of
 * it. Unrelated branches share a few generic lines, such as `break;`; a rewrite keeps most of them.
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
  const readTree = memoize(async (commit: string) => {
    const { stdout } = await execa("git", ["rev-parse", `${commit}^{tree}`], { cwd });
    return stdout;
  });
  const readRenames = memoize((range: string) => listRenames(cwd, range));
  const readMergeBase = memoize((commit: string) => findMergeBase(cwd, base, commit));
  const readBranchLines = memoize(async (paths: string) =>
    allLines(await readHunks(cwd, mergeBase, head, paths.split("\0"))),
  );

  /**
   * Where the reviewed change can start: at the review's own base, and at the branch's. A review of
   * one commit read less than the branch had changed by then, and a later commit can have edited
   * the same lines. A rewrite can preserve either change without the other.
   */
  async function reviewedScopes(from: string | null, reviewed: string): Promise<Set<string>> {
    const scopes = [from, await readMergeBase(reviewed)];
    return new Set(scopes.filter((scope) => scope !== null));
  }

  async function quotes(commit: string, path: string, evidence: string | null): Promise<boolean> {
    const quote = compactCode(evidence ?? "");
    return quote !== "" && ((await readCode(`${commit}:${path}`))?.includes(quote) ?? false);
  }

  async function stillFlags(finding: ReportedFinding): Promise<boolean> {
    const { file, evidence, headCommit: reviewed } = finding;
    const quote = compactCode(evidence ?? "");
    const hasQuote = (commit: string, path: string) => quotes(commit, path, evidence);

    const reviewedExists = await hasCommit(reviewed);
    const renamed =
      reviewedExists && (await readCode(`${head}:${file}`)) === null
        ? (await readRenames(`${reviewed}..${head}`)).get(file)
        : undefined;
    const path = renamed ?? file;

    // The branch itself adds the flagged code, whichever commit the review read it from.
    const quoted = await hasQuote(head, path);
    if (quoted && !(await hasQuote(mergeBase, file)) && !(await hasQuote(mergeBase, path)))
      return true;

    // The quote alone cannot place the finding: the base has that code too, or the review
    // quoted removed or abridged lines. Look for the reviewed change instead.
    if (!reviewedExists || (!quoted && (await hasQuote(reviewed, file)))) return false;
    if (await sameContent(reviewed)) return true;
    for (const from of await reviewedScopes(finding.fromCommit, reviewed)) {
      // Git shows a rename as a new file unless it also reads the old name. Read every name on
      // both sides, so that a rewrite that adds or drops a rename still compares the same lines.
      const names = new Set([file, path]);
      for (const range of [`${from}..${reviewed}`, `${mergeBase}..${head}`]) {
        for (const [source, renamedTo] of await readRenames(range))
          if (renamedTo === file || renamedTo === path) names.add(source);
      }
      const hunks = await readHunks(cwd, from, reviewed, [...names]);
      const branchLines = await readBranchLines([...names].join("\0"));
      // Other edits in the file say nothing about this finding, unless the quote is not near any.
      const flagged = hunks.filter(({ sides }) => sides.some((side) => side.includes(quote)));
      const reviewedLines = allLines(quote !== "" && flagged.length > 0 ? flagged : hunks);
      if (sharedPart(reviewedLines, branchLines) >= REWRITE_SHARE) return true;
    }
    return false;
  }

  /** A rewrite that only rewords commits, which also keeps changes that Git shows no lines for. */
  async function sameContent(reviewed: string): Promise<boolean> {
    return (await readTree(reviewed)) === (await readTree(head));
  }

  /** Whether the branch still makes the whole change in every file that `includes` accepts. */
  async function keepsScope(from: string, reviewed: string, includes: (path: string) => boolean) {
    let compared = false;
    for (const path of await listChangedPaths(cwd, from, reviewed)) {
      if (!includes(path)) continue;
      const reviewedLines = allLines(await readHunks(cwd, from, reviewed, [path]));
      // Git shows no lines for an empty file or a mode change, so there is nothing to compare.
      if (reviewedLines.length === 0) continue;
      if (sharedPart(reviewedLines, await readBranchLines(path)) < 1) return false;
      compared = true;
    }
    return compared;
  }

  const readFiles = memoize(async (commit: string) => new Set(await listFiles(cwd, commit)));
  const readChangedPaths = memoize((from: string) => listChangedPaths(cwd, from, head));

  return {
    hasQuote: (commit: string, { file, evidence }: Pick<ReportedFinding, "file" | "evidence">) =>
      quotes(commit, file, evidence),

    /**
     * Whether the branch itself adds the code that a finding quotes, in its file or, when the
     * branch lacks that file, in any new one. The state can hold many fixed findings, so this
     * starts no Git process for one in a file that the branch leaves alone.
     */
    async addsQuote({ file, evidence }: Pick<ReportedFinding, "file" | "evidence">) {
      const [changed, files] = [await readChangedPaths(mergeBase), await readFiles(head)];
      const names = files.has(file)
        ? [file].filter((name) => changed.has(name))
        : [...changed].filter((name) => files.has(name));
      for (const name of names)
        if ((await quotes(head, name, evidence)) && !(await quotes(mergeBase, name, evidence)))
          return true;
      return false;
    },

    /** Each finding once, in order, if its flagged code or change is still part of the branch. */
    async selectFindings<T extends ReportedFinding>(findings: T[]): Promise<T[]> {
      if (findings.length === 0) return [];
      const changed = await readChangedPaths(mergeBase);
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

    /** For concerns that quoted no code, which could be about any included file. */
    async keepsWholeChange(
      from: string | null,
      reviewed: string,
      includes: (path: string) => boolean,
    ): Promise<boolean> {
      if (!(await hasCommit(reviewed))) return false;
      if (await sameContent(reviewed)) return true;
      for (const scope of await reviewedScopes(from, reviewed)) {
        if (await keepsScope(scope, reviewed, includes)) return true;
      }
      return false;
    },
  };
}

export type RewrittenHistory = ReturnType<typeof matchRewrittenHistory>;

/** The same for an earlier version of the branch, as a review read it. */
export function matchVersion(cwd: string, { from, to }: { from: string; to: string }) {
  return matchRewrittenHistory(cwd, {
    base_commit: from,
    merge_base_commit: from,
    head_commit: to,
  });
}

export function memoize<T>(read: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const results = new Map<string, Promise<T>>();
  return (key) => {
    const result = results.get(key) ?? read(key);
    results.set(key, result);
    return result;
  };
}

/** The part of the reviewed lines that the branch changes too, from 0 to 1. */
function sharedPart(reviewed: string[], branch: string[]): number {
  if (reviewed.length === 0) return 0;
  const unmatched = new Map<string, number>();
  for (const line of branch) unmatched.set(line, (unmatched.get(line) ?? 0) + 1);
  const shared = reviewed.filter((line) => {
    const count = unmatched.get(line) ?? 0;
    unmatched.set(line, count - 1);
    return count > 0;
  });
  return shared.length / reviewed.length;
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

async function listFiles(cwd: string, commit: string): Promise<string[]> {
  const { stdout } = await execa(
    "git",
    ["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit],
    { cwd },
  );
  return stdout.split("\0");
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

/** New paths by old path. The fixed limit bounds the search, whatever the user's Git config says. */
export async function listRenames(cwd: string, range: string): Promise<Map<string, string>> {
  const { stdout } = await execa(
    "git",
    [
      "diff",
      "--name-status",
      "-z",
      "-M",
      "-l1000",
      "--diff-filter=R",
      "--no-relative",
      range,
      "--",
    ],
    { cwd },
  );
  // Each rename is three fields: the similarity score, the old path, and the new path.
  const fields = stdout.split("\0");
  const renames = new Map<string, string>();
  for (let index = 0; index + 2 < fields.length; index += 3)
    renames.set(fields[index + 1]!, fields[index + 2]!);
  return renames;
}

interface Hunk {
  /** Added and removed lines, each with its sign. Blank lines identify nothing. */
  lines: string[];
  /** The code before and after the change, with the lines around it. */
  sides: [before: string, after: string];
}

async function readHunks(cwd: string, from: string, to: string, paths: string[]): Promise<Hunk[]> {
  const { stdout } = await execa(
    "git",
    [
      "--no-literal-pathspecs",
      "diff",
      "--text",
      "--unified=3",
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
  // Every line inside a hunk has a prefix, so content cannot imitate these headers.
  return stdout.split(/^(?=diff --git )/m).flatMap((file) =>
    file
      .split(/^(?=@@ )/m)
      .slice(1)
      .map((hunk) => {
        const body = hunk.split("\n").slice(1);
        const side = (sign: string) =>
          compactCode(
            body
              .filter((line) => line[0] === " " || line[0] === sign)
              .map((line) => line.slice(1))
              .join("\n"),
          );
        return {
          // Exact lines, so that indenting code the base already has does not count as adding it.
          lines: body.filter((line) => /^[+-].*\S/.test(line)),
          sides: [side("-"), side("+")],
        };
      }),
  );
}

function allLines(hunks: Hunk[]): string[] {
  return hunks.flatMap(({ lines }) => lines);
}
