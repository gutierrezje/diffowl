import { execa } from "execa";
import { readCommitTrees, withScratchObjectStore } from "../git/diff.js";
import { listRenames } from "./rewritten-history.js";

export interface CommitRange {
  from: string;
  to: string;
}

/** The commits of a branch between two merges of its base, which share a merge base. */
export interface BranchPart {
  onto: string;
  /** First parents, newest first. */
  commits: string[];
}

export interface ReplayResult {
  /** The newest commit that makes exactly the reviewed change. Null when there is none. */
  find(range: CommitRange): string | null;
  /** Why Git could not look for the changes, if it could not. */
  failure: string | null;
}

/**
 * Finds where a branch still makes changes that were made elsewhere, such as what a review read
 * before a rebase, amend, squash or base move. Each change is merged onto the merge base of a
 * commit, as a rebase would do, and has to give the same included files as that commit. A conflict
 * in an included file always needs a review.
 *
 * This compares content, so it needs no ancestry. A clean merge can still break behavior when the
 * base and the change disagree without touching the same lines.
 */
export async function replayChanges(
  cwd: string,
  /** Newest first. */
  parts: BranchPart[],
  ranges: CommitRange[],
  includes: (path: string) => boolean,
): Promise<ReplayResult> {
  const found = new Map<string, string>();
  const result: ReplayResult = {
    find: (range) => found.get(rangeKey(range)) ?? null,
    failure: null,
  };
  const wanted = new Map(ranges.map((range) => [rangeKey(range), range]));
  if (wanted.size === 0) return result;
  try {
    const commits = [
      ...parts.flatMap(({ onto, commits }) => [onto, ...commits]),
      ...[...wanted.values()].flatMap(({ from, to }) => [from, to]),
    ];
    const trees = await readCommitTrees(commits, cwd);
    // Git deletes replaced commits after a while.
    const available = [...wanted].filter(([, { from, to }]) => trees.has(from) && trees.has(to));
    const made = await compareTrees(
      cwd,
      available.map(([, { from, to }]) => [trees.get(from)!, trees.get(to)!]),
      includes,
    );
    const changes = available.map(([key, range], index) => ({ key, range, made: made[index]! }));
    const matches = await Promise.all(
      parts.map((part) => matchChanges(cwd, part, trees, changes, includes)),
    );
    for (const [key, commit] of matches.flatMap((match) => [...match]))
      if (!found.has(key)) found.set(key, commit);
  } catch (error) {
    // The branch then needs a new review, so this must not fail the whole query.
    result.failure = (error instanceof Error ? error.message : String(error)).slice(0, 300);
  }
  return result;
}

export function rangeKey({ from, to }: CommitRange): string {
  return `${from}..${to}`;
}

/** Whether a commit still has all of a change, because merging the change onto it does nothing. */
export async function hasChange(cwd: string, commit: string, change: CommitRange) {
  const tree = (await readCommitTrees([commit], cwd)).get(commit);
  const [merge] = await withScratchObjectStore(cwd, (env) => mergeOnto(cwd, env, commit, [change]));
  return merge !== undefined && merge.conflicts.length === 0 && merge.tree === tree;
}

/** Included files that differ from `onto`, each with its mode and object. */
type ChangedFiles = Map<string, string>;

interface Change {
  key: string;
  range: CommitRange;
  made: FileChange[];
}

async function matchChanges(
  cwd: string,
  { onto, commits }: BranchPart,
  trees: ReadonlyMap<string, string>,
  changes: Change[],
  includes: (path: string) => boolean,
): Promise<Map<string, string>> {
  const treeOf = (commit: string) => {
    const tree = trees.get(commit);
    if (tree === undefined) throw new Error(`Git cannot read the files in ${commit}.`);
    return tree;
  };
  // Comparing every commit with `onto` would repeat the whole branch each time.
  const [newest = [], ...steps] = await compareTrees(
    cwd,
    [onto, ...commits.slice(0, -1)].map((from, index) => [treeOf(from), treeOf(commits[index]!)]),
    includes,
  );

  const targets = new Map<string, ChangedFiles>();
  const undecided = new Set<Change>();
  for (const change of changes) {
    if (change.range.from === onto) targets.set(change.key, changedFiles(change.made));
    else undecided.add(change);
  }
  const elsewhere: Change[] = [];
  if (undecided.size > 0) {
    // The state holds reviews of every branch, and merging them all is slow.
    const existing = await listFiles(cwd, onto);
    walkBack(commits, newest, steps, (_, files) => {
      for (const change of undecided) {
        if (!canGive(change.made, files, existing)) continue;
        elsewhere.push(change);
        undecided.delete(change);
      }
    });
  }
  if (elsewhere.length > 0) {
    await withScratchObjectStore(cwd, async (env) => {
      const merges = await mergeOnto(
        cwd,
        env,
        onto,
        elsewhere.map(({ range }) => range),
      );
      const merged = elsewhere.flatMap(({ key, range, made }, index) => {
        const { tree, conflicts } = merges[index]!;
        const names = new Set(made.map(({ name }) => name));
        return conflicts.some(includes) ? [] : [{ key, range, names, tree }];
      });
      const replayed = await compareTrees(
        cwd,
        merged.map(({ tree }) => [treeOf(onto), tree]),
        includes,
        env,
      );
      for (const [index, { key, range, names }] of merged.entries()) {
        const files = changedFiles(replayed[index]!);
        // Each new name must be a file that the change has under the name before a base rename.
        // Otherwise the base brought a file into scope that the review skipped.
        const added = [...files.keys()].filter((name) => !names.has(name));
        const renames = added.length === 0 ? [] : await listRenames(cwd, `${range.from}..${onto}`);
        const known = new Set(
          [...renames].flatMap(([before, after]) =>
            names.has(toLatin1(before)) ? [toLatin1(after)] : [],
          ),
        );
        if (added.every((name) => known.has(name))) targets.set(key, files);
      }
    });
  }

  const found = new Map<string, string>();
  walkBack(commits, newest, steps, (commit, files) => {
    for (const [key, target] of targets) {
      if (target.size !== files.size) continue;
      if (![...target].every(([name, content]) => files.get(name) === content)) continue;
      found.set(key, commit);
      targets.delete(key);
    }
  });
  return found;
}

/**
 * Whether merging the change onto a commit with the `existing` files could give exactly `files`.
 * It cannot when a file that the base left alone would come out differently.
 */
function canGive(
  made: FileChange[],
  files: ChangedFiles,
  existing: ReadonlyMap<string, string>,
): boolean {
  let spare = 0;
  let shared = 0;
  for (const { name, before, after } of made) {
    const content = files.get(name);
    if (content !== undefined) shared++;
    if (before.startsWith(ABSENT_MODE)) {
      // The base can have changed the content, when the change renames a file.
      if (content === undefined && !existing.has(name)) return false;
    } else if (existing.get(name) === before) {
      if (content !== after) return false;
    } else if (!existing.has(name)) spare++;
  }
  // The merge gives other files only where the base renamed one, which `onto` then lacks.
  return files.size - shared <= spare;
}

/** Visits the commits that change any included file, newest first. */
function walkBack(
  commits: string[],
  newest: FileChange[],
  steps: FileChange[][],
  visit: (commit: string, files: ChangedFiles) => void,
): void {
  const files = changedFiles(newest);
  // A file is missing here only while it is the same as in `onto`.
  const original = new Map(newest.map(({ name, before }) => [name, before]));
  for (const [index, commit] of commits.entries()) {
    for (const { name, before, after } of index === 0 ? [] : steps[index - 1]!) {
      if (!original.has(name)) original.set(name, before);
      if (after === original.get(name)) files.delete(name);
      else files.set(name, after);
    }
    // An empty change would match every review of work that the base already has.
    if (files.size > 0) visit(commit, files);
  }
}

function toLatin1(name: string): string {
  return Buffer.from(name).toString("latin1");
}

function changedFiles(changes: FileChange[]): ChangedFiles {
  return new Map(changes.map(({ name, after }) => [name, after]));
}

/** Merges each change onto the commit in one Git process. Needs Git 2.40 or later. */
async function mergeOnto(
  cwd: string,
  env: NodeJS.ProcessEnv,
  onto: string,
  ranges: CommitRange[],
): Promise<{ tree: string; conflicts: string[] }[]> {
  const { stdout } = await execa(
    "git",
    ["merge-tree", "--write-tree", "--stdin", "-z", "--name-only", "--messages"],
    {
      cwd,
      env,
      input: ranges.map(({ from, to }) => `${from} -- ${onto} ${to}\n`).join(""),
    },
  );
  const fields = stdout.split("\0");
  let next = 0;
  const read = () => {
    const field = fields[next++];
    if (field === undefined) throw new Error("Unexpected output from git merge-tree.");
    return field;
  };
  // Each merge is a status, a tree, the conflicted files, and messages. An empty field ends each
  // list. A message is a count, that many paths, a type, and a text. The messages name every
  // conflict from the root of the repository. The file list is relative to the current directory
  // and omits some conflicts, such as a directory that the base split in two.
  return ranges.map(() => {
    const status = read();
    const tree = read();
    while (read() !== "");
    const conflicts: string[] = [];
    for (let count = read(); count !== ""; count = read()) {
      const paths = Array.from({ length: Number(count) }, read);
      if (read().startsWith("CONFLICT")) conflicts.push(...paths);
      read();
    }
    if (status !== "1" && conflicts.length === 0)
      throw new Error("Git reported a conflict without a path.");
    return { tree, conflicts };
  });
}

/** The mode of a file that a commit does not have. Its object ID is as long as the others. */
const ABSENT_MODE = "000000";

// Names stay in Latin-1, one character per byte, so that two names that are not valid UTF-8 differ.
interface FileChange {
  name: string;
  /** Mode and object on each side. */
  before: string;
  after: string;
}

/** Compares each pair of trees in one Git process, whatever the user's diff settings are. */
async function compareTrees(
  cwd: string,
  pairs: [from: string, to: string][],
  includes: (path: string) => boolean,
  env: NodeJS.ProcessEnv = {},
): Promise<FileChange[][]> {
  if (pairs.length === 0) return [];
  const { stdout } = await execa(
    "git",
    ["diff-tree", "--stdin", "-r", "--raw", "-z", "--no-renames", "--ignore-submodules=none"],
    {
      cwd,
      env,
      encoding: "latin1",
      stripFinalNewline: false,
      input: pairs.map((pair) => `${pair.join(" ")}\n`).join(""),
    },
  );
  const results: FileChange[][] = [];
  const fields = stdout.split("\0");
  for (let index = 0; index < fields.length; index++) {
    // A line with the two trees starts each pair, also when the trees are equal. An entry is its
    // modes, objects and status, then a path.
    const starts = fields[index]!.split("\n");
    const entry = starts.pop()!;
    for (const _ of starts) results.push([]);
    if (entry === "") continue;
    const name = fields[++index]!;
    if (!includes(Buffer.from(name, "latin1").toString("utf8"))) continue;
    const [oldMode, newMode, oldObject, newObject] = entry.slice(1).split(" ");
    results.at(-1)!.push({
      name,
      before: `${oldMode} ${oldObject}`,
      after: `${newMode} ${newObject}`,
    });
  }
  if (results.length !== pairs.length) throw new Error("Unexpected output from git diff-tree.");
  return results;
}

/** The mode and object of every file in a commit. */
async function listFiles(cwd: string, commit: string): Promise<Map<string, string>> {
  const { stdout } = await execa("git", ["ls-tree", "-r", "-z", "--full-tree", commit], {
    cwd,
    encoding: "latin1",
  });
  return new Map(
    stdout
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const [mode, , object] = entry.split("\t", 1)[0]!.split(" ");
        return [entry.slice(entry.indexOf("\t") + 1), `${mode} ${object}`] as const;
      }),
  );
}
