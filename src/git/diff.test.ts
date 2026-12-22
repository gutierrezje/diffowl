import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import {
  getBranchDiff,
  getCommitComparison,
  getCommitDiff,
  getStagedComparison,
  getStagedDiff,
  openStagedIndex,
  parseDiff,
  parseGitDiffLine,
  planProcessTreeKill,
  resolveCommitRef,
  isDocFile,
  isDocOnlyDiff,
  unescapePath,
} from "./diff.js";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const originalCwd = process.cwd();
let tempDirs: string[] = [];

afterEach(async () => {
  process.chdir(originalCwd);
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs = [];
});

async function readFixture(name: string): Promise<string> {
  return readFile(join(fixturesDir, name), "utf-8");
}

describe("staged index scratch", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function pin(root: string, temp: string) {
    for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, temp);
    const index = await openStagedIndex(root);
    onTestFinished(index.dispose);
    return index.path;
  }

  it.each(["bare", "split"])("pins a %s alternate index in system temp", async (kind) => {
    const root = await createGitRepo(
      process.platform === "win32" ? "diffowl-index-" : "diffowl-index-\n",
    );
    const temp = await mkdtemp(join(tmpdir(), "diffowl-safe-temp-"));
    tempDirs.push(temp);
    await writeFile(join(root, "value.ts"), "export const value = 1;\n");
    await execa("git", ["add", "value.ts"], { cwd: root });
    let cwd = root;
    if (kind === "bare") {
      cwd = join(temp, "bare");
      await execa("git", ["init", "--bare", cwd]);
    } else {
      await execa("git", ["update-index", "--split-index"], { cwd: root });
    }
    const alternate = join(root, ".git", "alternate");
    await copyFile(join(root, ".git", "index"), alternate);
    const expected = (await execa("git", ["ls-files", "--stage"], { cwd: root })).stdout;
    vi.stubEnv("GIT_INDEX_FILE", alternate);
    const path = await pin(cwd, temp);
    expect(dirname(dirname(path))).toBe(await realpath(temp));
    const actual = await execa("git", ["ls-files", "--stage"], {
      cwd,
      env: { GIT_INDEX_FILE: path },
    });
    expect(actual.stdout).toBe(expected);
  });

  it.each(["inside", "missing", "file", "markerless"])(
    "keeps the private index out of git add when the temp directory is %s",
    async (kind) => {
      const root = await createGitRepo("diffowl-index-fallback-");
      const temp = join(root, "temp");
      let metadata = join(root, ".git");
      if (kind === "markerless") {
        metadata = await mkdtemp(join(tmpdir(), "diffowl-metadata-"));
        tempDirs.push(metadata);
        await rename(join(root, ".git"), join(metadata, "git"));
        metadata = join(metadata, "git");
        vi.stubEnv("GIT_DIR", metadata);
        vi.stubEnv("GIT_WORK_TREE", root);
      }
      if (kind === "inside" || kind === "markerless") await mkdir(temp);
      if (kind === "file") await writeFile(temp, "");
      const path = await pin(root, temp);
      expect(dirname(dirname(path))).toBe(await realpath(metadata));
      await execa("git", ["add", "-A"], { cwd: root });
      expect((await execa("git", ["ls-files"], { cwd: root })).stdout).toBe(
        kind === "file" ? "temp" : "",
      );
    },
  );
});

describe("parseDiff", () => {
  it(
    "reviews committed branch changes from the merge base to HEAD",
    { timeout: 15_000 },
    async () => {
      const root = await createGitRepo("diffowl-branch-diff-");
      await commitFile(root, "shared.txt", "initial\n", "initial");
      const { stdout: initial } = await execa("git", ["rev-parse", "HEAD"], { cwd: root });
      await execa("git", ["switch", "-c", "feature"], { cwd: root });
      await commitFile(root, "feature.txt", "one\n", "feature one");
      await commitFile(root, "feature.txt", "one\ntwo\n", "feature two");
      const { stdout: head } = await execa("git", ["rev-parse", "HEAD"], { cwd: root });
      await execa("git", ["switch", "main"], { cwd: root });
      await commitFile(root, "base-only.txt", "base\n", "base only");
      await execa("git", ["switch", "feature"], { cwd: root });

      const result = await getBranchDiff("main", root);

      expect(result.baseRef).toBe("main");
      expect(result.headCommit).toBe(head);
      expect(result.mergeBaseCommit).toBe(initial);
      expect(result.baseCommit).not.toBe(result.mergeBaseCommit);
      expect(result.diff.files.map((file) => file.path)).toEqual(["feature.txt"]);
      expect(result.diff.raw).toContain("+one");
      expect(result.diff.raw).toContain("+two");
      expect(result.diff.raw).not.toContain("base-only.txt");
    },
  );

  it("prefers origin/HEAD when auto-detecting the branch base", async () => {
    const root = await createGitRepo("diffowl-default-base-");
    await commitFile(root, "shared.txt", "initial\n", "initial");
    const { stdout: initial } = await execa("git", ["rev-parse", "HEAD"], { cwd: root });
    await execa("git", ["branch", "master"], { cwd: root });
    await execa("git", ["branch", "trunk"], { cwd: root });
    await execa("git", ["update-ref", "refs/remotes/origin/trunk", initial], { cwd: root });
    await execa("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"], {
      cwd: root,
    });
    await execa("git", ["switch", "-c", "feature"], { cwd: root });
    await commitFile(root, "feature.txt", "feature\n", "feature");

    const result = await getBranchDiff(undefined, root);

    expect(result.baseRef).toBe("origin/trunk");
    expect(result.diff.files.map((file) => file.path)).toEqual(["feature.txt"]);
  });

  it.each(["main", "master"])("falls back to the local %s branch", async (baseName) => {
    const root = await createGitRepo("diffowl-local-base-");
    await commitFile(root, "shared.txt", "initial\n", "initial");
    if (baseName === "master") {
      await execa("git", ["branch", "-m", "master"], { cwd: root });
    }
    await execa("git", ["switch", "-c", "feature"], { cwd: root });
    await commitFile(root, "feature.txt", "feature\n", "feature");

    await expect(getBranchDiff(undefined, root)).resolves.toMatchObject({ baseRef: baseName });
  });

  it("excludes staged and unstaged changes from the committed branch diff", async () => {
    const root = await createGitRepo("diffowl-clean-branch-diff-");
    await commitFile(root, "shared.txt", "initial\n", "initial");
    await execa("git", ["switch", "-c", "feature"], { cwd: root });
    await commitFile(root, "committed.txt", "committed\n", "committed");
    await writeFile(join(root, "staged.txt"), "staged\n", "utf-8");
    await execa("git", ["add", "staged.txt"], { cwd: root });
    await writeFile(join(root, "unstaged.txt"), "unstaged\n", "utf-8");

    const result = await getBranchDiff("main", root);

    expect(result.diff.files.map((file) => file.path)).toEqual(["committed.txt"]);
    expect(result.diff.raw).not.toContain("staged.txt");
    expect(result.diff.raw).not.toContain("unstaged.txt");
  });

  it("reports invalid explicit and undetectable default base refs", async () => {
    const root = await createGitRepo("diffowl-missing-base-");
    await commitFile(root, "shared.txt", "initial\n", "initial");
    await execa("git", ["branch", "-m", "feature"], { cwd: root });

    await expect(getBranchDiff("missing-ref", root)).rejects.toThrow(
      "Invalid commit ref: missing-ref",
    );
    await expect(getBranchDiff(undefined, root)).rejects.toThrow(
      "Could not detect a default branch",
    );
  });

  it("parses a realistic multi-file git show fixture", async () => {
    const result = parseDiff(await readFixture("standard-multi-file.diff"));

    expect(result.files).toEqual([
      { path: "src/git/diff.ts", status: "modified", additions: 2, deletions: 1 },
      { path: "README.md", status: "modified", additions: 1, deletions: 1 },
    ]);
    expect(result.summary).toBe("~ src/git/diff.ts (+2/-1)\n~ README.md (+1/-1)");
  });

  it("preserves parser diagnostics", () => {
    const result = parseDiff("diff --git a/src/app.ts b/src/app.ts", ["diff truncated"]);

    expect(result.diagnostics).toEqual(["diff truncated"]);
  });

  it("retains complete patches when Git output ends inside the next header", () => {
    const complete = "diff --git a/one b/one\n@@ -1 +1 @@\n-old\n+new\n";
    const raw = complete + "diff --git a/partial";
    const diagnostics = ["Git diff output exceeded 2 MB"];
    const result = parseDiff(raw, diagnostics);

    expect(result.raw).toBe(raw);
    expect(result.diagnostics).toEqual(diagnostics);
    expect(result.files).toEqual([{ path: "one", status: "modified", additions: 1, deletions: 1 }]);
    expect(result.patches?.map((patch) => patch.raw)).toEqual([complete]);
    expect(() => parseDiff(raw)).toThrow("Cannot parse Git diff header");
    expect(() => parseDiff(raw + "\n", diagnostics)).toThrow("Cannot parse Git diff header");
  });

  it.each([
    "index 1234567..abcdef0 100644\n--- a/one\n+++ b/one",
    "new file mode 100644",
    "deleted file mode 100644",
  ])("does not review an unfinished patch containing only %s", (metadata) => {
    const raw = `diff --git a/one b/one\n${metadata}\n`;
    expect(parseDiff(raw, ["Git diff output exceeded 2 MB"]).files).toEqual([]);
  });

  it("does not count an unterminated line in a truncated hunk", () => {
    const raw = "diff --git a/one b/one\n@@ -1 +1,2 @@\n-old\n+complete\n+part";
    const result = parseDiff(raw, ["Git diff output exceeded 2 MB"]);

    expect(result.raw).toBe(raw);
    expect(result.files).toEqual([{ path: "one", status: "modified", additions: 1, deletions: 1 }]);
    expect(result.patches?.[0]?.changedLines).toEqual([1]);
  });

  it("returns partial staged diff with diagnostics when git output exceeds the buffer", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-large-diff-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await writeFile("large.txt", "initial\n", "utf-8");
    await execa("git", ["add", "."]);
    await execa("git", [
      "-c",
      "user.name=DiffOwl Test",
      "-c",
      "user.email=diffowl@example.test",
      "commit",
      "-m",
      "initial",
    ]);

    await writeFile("large.txt", `${"x".repeat(2_200_000)}\n`, "utf-8");
    await execa("git", ["add", "large.txt"]);

    const result = await getStagedDiff();

    expect(result.raw.length).toBeGreaterThan(0);
    expect(result.raw.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(result.files[0]!).toMatchObject({ path: "large.txt", status: "modified" });
    expect(result.diagnostics?.[0]).toContain("Git diff output exceeded");
  });

  it("resolves and reviews a specific commit ref", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-commit-diff-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await writeFile("file.txt", "one\n", "utf-8");
    await execa("git", ["add", "."]);
    await execa("git", [
      "-c",
      "user.name=DiffOwl Test",
      "-c",
      "user.email=diffowl@example.test",
      "commit",
      "-m",
      "initial",
    ]);

    await writeFile("file.txt", "two\n", "utf-8");
    await execa("git", ["add", "."]);
    await execa("git", [
      "-c",
      "user.name=DiffOwl Test",
      "-c",
      "user.email=diffowl@example.test",
      "commit",
      "-m",
      "second",
    ]);
    const { stdout: secondSha } = await execa("git", ["rev-parse", "HEAD"]);

    await writeFile("file.txt", "three\n", "utf-8");
    await execa("git", ["add", "."]);
    await execa("git", [
      "-c",
      "user.name=DiffOwl Test",
      "-c",
      "user.email=diffowl@example.test",
      "commit",
      "-m",
      "third",
    ]);

    await expect(resolveCommitRef(secondSha.trim())).resolves.toBe(secondSha.trim());
    await expect(resolveCommitRef("missing-ref")).rejects.toThrow("Invalid commit ref");

    const result = await getCommitDiff(secondSha.trim());

    expect(result.files).toEqual([
      { path: "file.txt", status: "modified", additions: 1, deletions: 1 },
    ]);
    expect(result.raw).toContain("+two");
    expect(result.raw).not.toContain("+three");
  });

  // #165/#169 chose first-parent scope; #242 narrows a merge to what the merge itself changed.
  it("finds nothing to review in a clean merge commit", async () => {
    const root = await createMergeRepo("diffowl-clean-merge-diff-");
    await execa("git", ["merge", "--no-ff", "main", "-m", "merge main"], { cwd: root });

    const comparison = await getCommitComparison("HEAD", root);

    expect(comparison.baseCommit).toBe(await revParse(root, "HEAD^1"));
    expect(comparison.diff.files).toEqual([]);
    expect(comparison.diff.raw).not.toContain("main-only.ts");
    expect(comparison.diff.diagnostics ?? []).toEqual([]);
    expect(comparison.scope).toBe("merge");
  });

  it("reviews staged changes during a conflict and only the resolution after commit", async () => {
    const root = await createMergeRepo("diffowl-conflict-merge-diff-");
    await execa("git", ["switch", "main"], { cwd: root });
    await commitFile(root, "shared.txt", "main\n", "main edits shared");
    await execa("git", ["switch", "feature"], { cwd: root });
    await commitFile(root, "shared.txt", "feature\n", "feature edits shared");
    await expect(execa("git", ["merge", "main"], { cwd: root })).rejects.toThrow();

    const staged = await getStagedComparison(root, undefined, () => true);
    expect(staged.diff.files.map((file) => file.path)).toEqual(["main-only.ts"]);
    expect(staged.diff.raw).toContain("+export const fromMain = true;");

    await commitFile(root, "shared.txt", "resolved\n", "resolve merge");

    const result = await getCommitDiff("HEAD", root);

    expect(result.files.map((file) => file.path)).toEqual(["shared.txt"]);
    expect(result.raw).toContain("+resolved");
    expect(result.raw).not.toContain("main-only.ts");
  });

  it("leaves the repository's object store unchanged when comparing a merge", async () => {
    const root = await createMergeRepo("diffowl-merge-objects-");
    await execa("git", ["switch", "main"], { cwd: root });
    await commitFile(root, "shared.txt", "main\n", "main edits shared");
    await execa("git", ["switch", "feature"], { cwd: root });
    await commitFile(root, "shared.txt", "feature\n", "feature edits shared");
    await expect(execa("git", ["merge", "main"], { cwd: root })).rejects.toThrow();
    await commitFile(root, "shared.txt", "resolved\n", "resolve merge");
    const objects = async () => (await execa("git", ["count-objects", "-v"], { cwd: root })).stdout;
    const before = await objects();

    const result = await getCommitDiff("HEAD", root);

    expect(result.raw).toContain("+resolved");
    expect(await objects()).toBe(before);
  });

  it("compares a merge in a repository with a custom object directory", async () => {
    const root = await createMergeRepo("diffowl-merge-custom-objects-");
    await execa("git", ["merge", "--no-ff", "--no-commit", "main"], { cwd: root });
    await commitFile(root, "feature-only.ts", "export const feature = false;\n", "merge main");
    const custom = join(root, "custom-objects");
    await rename(join(root, ".git", "objects"), custom);
    await mkdir(join(root, ".git", "objects"));
    const previous = process.env["GIT_OBJECT_DIRECTORY"];
    process.env["GIT_OBJECT_DIRECTORY"] = custom;
    try {
      const result = await getCommitDiff("HEAD", root);

      expect(result.files.map((file) => file.path)).toEqual(["feature-only.ts"]);
    } finally {
      if (previous === undefined) delete process.env["GIT_OBJECT_DIRECTORY"];
      else process.env["GIT_OBJECT_DIRECTORY"] = previous;
    }
  });

  it("compares a merge whose commits live behind configured alternates", async () => {
    const source = await createMergeRepo("diffowl-merge-alternates-source-");
    await execa("git", ["merge", "--no-ff", "--no-commit", "main"], { cwd: source });
    await commitFile(source, "feature-only.ts", "export const feature = false;\n", "merge main");
    const root = await mkdtemp(join(tmpdir(), "diffowl-merge-alternates-clone-"));
    tempDirs.push(root);
    // A shared clone reads every source object through .git/objects/info/alternates.
    await execa("git", ["clone", "--quiet", "--shared", source, root]);
    const { stdout: local } = await execa("git", ["count-objects", "-v"], { cwd: root });
    expect(local).toMatch(/^count: 0$/m);
    expect(local).toMatch(/^packs: 0$/m);

    const result = await getCommitDiff("HEAD", root);

    expect(result.files.map((file) => file.path)).toEqual(["feature-only.ts"]);
  });

  it("reviews an edit that no parent made in a merge commit", async () => {
    const root = await createMergeRepo("diffowl-evil-merge-diff-");
    await execa("git", ["merge", "--no-ff", "--no-commit", "main"], { cwd: root });
    await commitFile(root, "feature-only.ts", "export const feature = false;\n", "merge main");

    const result = await getCommitDiff("HEAD", root);

    expect(result.files).toEqual([
      { path: "feature-only.ts", status: "modified", additions: 1, deletions: 1 },
    ]);
  });

  it("parses realistic rename, delete, and binary entries", async () => {
    const result = parseDiff(await readFixture("rename-delete-binary.diff"));

    expect(result.files).toEqual([
      {
        oldPath: "src/old name.ts",
        path: "src/new name.ts",
        status: "renamed",
        additions: 1,
        deletions: 1,
      },
      { path: "src/removed.ts", status: "deleted", additions: 0, deletions: 2 },
      { path: "assets/logo.png", status: "modified", additions: 0, deletions: 0 },
    ]);
    expect(result.summary).toBe(
      "> src/old name.ts -> src/new name.ts (+1/-1)\n- src/removed.ts (+0/-2)\n~ assets/logo.png (+0/-0)",
    );
  });

  it("parses standard unquoted paths and counts additions and deletions", () => {
    const rawDiff = [
      "diff --git a/src/cli.ts b/src/cli.ts",
      "index 1234567..89abcde 100644",
      "--- a/src/cli.ts",
      "+++ b/src/cli.ts",
      "@@ -10,3 +10,4 @@",
      " unchanged line",
      "-deleted line",
      "+added line 1",
      "+added line 2",
    ].join("\n");

    const result = parseDiff(rawDiff);

    expect(result.files).toHaveLength(1);
    const file = result.files[0]!;
    expect(file.path).toBe("src/cli.ts");
    expect(file.status).toBe("modified");
    expect(file.additions).toBe(2);
    expect(file.deletions).toBe(1);
  });

  it("parses quoted paths with spaces", () => {
    const rawDiff = [
      'diff --git "a/src/my folder/file name.ts" "b/src/my folder/file name.ts"',
      "index 1234567..89abcde 100644",
      '--- "a/src/my folder/file name.ts"',
      '+++ "b/src/my folder/file name.ts"',
      "@@ -1,2 +1,3 @@",
      " unchanged",
      "+added line",
    ].join("\n");

    const result = parseDiff(rawDiff);

    expect(result.files).toHaveLength(1);
    const file = result.files[0]!;
    expect(file.path).toBe("src/my folder/file name.ts");
    expect(file.status).toBe("modified");
    expect(file.additions).toBe(1);
    expect(file.deletions).toBe(0);
  });

  it("parses quoted paths with escaped characters", () => {
    const rawDiff = [
      'diff --git "a/src/my \\"cool\\" file.ts" "b/src/my \\"cool\\" file.ts"',
      "index 1234567..89abcde 100644",
      "@@ -1,1 +1,2 @@",
      " unchanged",
      "+added",
    ].join("\n");

    const result = parseDiff(rawDiff);

    expect(result.files).toHaveLength(1);
    const file = result.files[0]!;
    expect(file.path).toBe('src/my "cool" file.ts');
    expect(file.status).toBe("modified");
  });

  it("decodes UTF-8 octal escapes in quoted diff paths", () => {
    expect(
      parseGitDiffLine('diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"'),
    ).toEqual({
      pathA: "src/café.ts",
      pathB: "src/café.ts",
    });
    expect(unescapePath('"src/caf\\303\\251.ts"')).toBe("src/café.ts");
  });

  it("strictly decodes quoted Git paths without removing valid Unicode characters", () => {
    expect(unescapePath('"\\357\\273\\277\\357\\277\\275.ts"', true)).toBe("\uFEFF\uFFFD.ts");
    expect(() => unescapePath('"\\377.ts"', true)).toThrow();
  });

  it("parses quoted paths emitted by Git for non-ASCII filenames", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-quoted-path-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await execa("git", ["config", "core.quotePath", "true"]);
    await writeFile("café.ts", "export const value = 1;\n", "utf-8");
    await execa("git", ["add", "café.ts"]);

    const { stdout } = await execa("git", ["diff", "--staged", "--patch"]);
    expect(stdout).toContain("\\303\\251");
    expect(parseDiff(stdout).files).toEqual([
      { path: "café.ts", status: "added", additions: 1, deletions: 0 },
    ]);
  });

  it("parses combined merge conflict diffs (diff --cc and diff --combined)", () => {
    const rawDiffCC = [
      'diff --cc "src/conflict file.ts"',
      "index 1234567,7654321..89abcde",
      "--- a/src/conflict file.ts",
      "+++ b/src/conflict file.ts",
      "@@@ -1,2 +1,3 @@@",
      "  unchanged",
      "++added in merge",
    ].join("\n");

    const resultCC = parseDiff(rawDiffCC);

    expect(resultCC.files).toHaveLength(1);
    const fileCC = resultCC.files[0]!;
    expect(fileCC.path).toBe("src/conflict file.ts");
    expect(fileCC.status).toBe("modified");
    expect(fileCC.additions).toBe(1);

    const rawDiffCombined = [
      "diff --combined src/combined.ts",
      "index 1234567,7654321..89abcde",
      "@@@ -1,2 +1,3 @@@",
      "  unchanged",
      "++added",
    ].join("\n");

    const resultCombined = parseDiff(rawDiffCombined);

    expect(resultCombined.files).toHaveLength(1);
    const fileCombined = resultCombined.files[0]!;
    expect(fileCombined.path).toBe("src/combined.ts");
    expect(fileCombined.status).toBe("modified");
  });

  it("counts combined diff result additions and deletions by parent columns", () => {
    const result = parseDiff(
      [
        "diff --cc src/combined.ts",
        "index 1111111,2222222..3333333",
        "@@@ -1,2 -1,2 +1,2 @@@",
        "- parent one only",
        " -parent two only",
        "++merged addition",
        " +second-parent addition",
        "  unchanged",
      ].join("\n"),
    );

    expect(result.files[0]).toMatchObject({ additions: 2, deletions: 2 });
  });

  it("parses renames with unquoted and quoted target paths", () => {
    const rawDiffRenameQuoted = [
      "diff --git a/old_name.ts b/new_name.ts",
      "similarity index 85%",
      "rename from old_name.ts",
      'rename to "src/new name.ts"',
    ].join("\n");

    const resultRenameQuoted = parseDiff(rawDiffRenameQuoted);

    expect(resultRenameQuoted.files).toHaveLength(1);
    const file = resultRenameQuoted.files[0]!;
    expect(file.path).toBe("src/new name.ts");
    expect(file.status).toBe("renamed");
    if (file.status === "renamed") {
      expect(file.oldPath).toBe("old_name.ts");
    }
  });

  it("handles mode-only changes", () => {
    const rawDiffMode = ["diff --git a/foo.sh b/foo.sh", "old mode 100644", "new mode 100755"].join(
      "\n",
    );

    const resultMode = parseDiff(rawDiffMode);

    const partial = parseDiff(rawDiffMode + "\ndiff --g", ["Git diff output exceeded 2 MB"]);
    expect(partial.files).toEqual(resultMode.files);
    expect(partial.patches?.[0]?.raw).toBe(rawDiffMode + "\n");
    expect(resultMode.files).toHaveLength(1);
    const file = resultMode.files[0]!;
    expect(file.path).toBe("foo.sh");
    expect(file.status).toBe("modified");
    expect(file.additions).toBe(0);
    expect(file.deletions).toBe(0);
  });

  it("unescapes paths ending with escaped quotes properly", () => {
    const rawDiffRenameEscapedQuote = [
      "diff --git a/old.ts b/new.ts",
      "similarity index 85%",
      "rename from old.ts",
      'rename to "src/new_\\""',
    ].join("\n");

    const result = parseDiff(rawDiffRenameEscapedQuote);

    expect(result.files).toHaveLength(1);
    const file = result.files[0]!;
    expect(file.path).toBe('src/new_"');
    expect(file.status).toBe("renamed");
    if (file.status === "renamed") {
      expect(file.oldPath).toBe("old.ts");
    }
  });

  it("handles diff.noprefix=true formats correctly", () => {
    const rawDiffNoPrefix = [
      "diff --git src/cli.ts src/cli.ts",
      "index 1234567..89abcde 100644",
      "--- src/cli.ts",
      "+++ src/cli.ts",
      "@@ -10,1 +10,2 @@",
      " unchanged",
      "+added",
    ].join("\n");

    const result = parseDiff(rawDiffNoPrefix);

    expect(result.files).toHaveLength(1);
    const file = result.files[0]!;
    expect(file.path).toBe("src/cli.ts");
    expect(file.status).toBe("modified");
    expect(file.additions).toBe(1);
  });

  it("handles diff.noprefix=true formats with files starting with 'a/' correctly", () => {
    const rawDiffNoPrefixA = [
      "diff --git a/foo.ts a/foo.ts",
      "index 1234567..89abcde 100644",
      "--- a/foo.ts",
      "+++ a/foo.ts",
      "@@ -1,1 +1,2 @@",
      " unchanged",
      "+added",
    ].join("\n");

    const result = parseDiff(rawDiffNoPrefixA);

    expect(result.files).toHaveLength(1);
    const file = result.files[0]!;
    expect(file.path).toBe("a/foo.ts"); // Should not strip a/ because both start with a/ (no prefix pair)
    expect(file.status).toBe("modified");
  });

  it("handles diff.mnemonicprefix=true formats correctly", () => {
    const rawDiffMnemonic = [
      "diff --git i/src/cli.ts w/src/cli.ts",
      "index 1234567..89abcde 100644",
      "--- i/src/cli.ts",
      "+++ w/src/cli.ts",
      "@@ -1,1 +1,2 @@",
      " unchanged",
      "+added",
    ].join("\n");

    const result = parseDiff(rawDiffMnemonic);

    expect(result.files).toHaveLength(1);
    const file = result.files[0]!;
    expect(file.path).toBe("src/cli.ts");
    expect(file.status).toBe("modified");
  });

  it("handles CRLF (\\r\\n) line endings correctly", () => {
    const rawDiffCRLF = [
      "diff --git a/src/cli.ts b/src/cli.ts\r",
      "index 1234567..89abcde 100644\r",
      "--- a/src/cli.ts\r",
      "+++ b/src/cli.ts\r",
      "@@ -10,3 +10,4 @@\r",
      " unchanged line\r",
      "-deleted line\r",
      "+added line 1\r",
      "+added line 2\r",
    ].join("\n");

    const result = parseDiff(rawDiffCRLF);

    expect(result.files).toHaveLength(1);
    const file = result.files[0]!;
    expect(file.path).toBe("src/cli.ts");
    expect(file.status).toBe("modified");
    expect(file.additions).toBe(2);
    expect(file.deletions).toBe(1);
  });

  it("handles CRLF renames with quoted target paths correctly", () => {
    const rawDiffRenameQuotedCRLF = [
      "diff --git a/old_name.ts b/new_name.ts\r",
      "similarity index 85%\r",
      "rename from old_name.ts\r",
      'rename to "src/new name.ts"\r',
    ].join("\n");

    const result = parseDiff(rawDiffRenameQuotedCRLF);

    expect(result.files).toHaveLength(1);
    const file = result.files[0]!;
    expect(file.path).toBe("src/new name.ts");
    expect(file.status).toBe("renamed");
    if (file.status === "renamed") {
      expect(file.oldPath).toBe("old_name.ts");
    }
  });
});

async function createGitRepo(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(root);
  await execa("git", ["init", "--initial-branch=main"], { cwd: root });
  await execa("git", ["config", "user.name", "DiffOwl Test"], { cwd: root });
  await execa("git", ["config", "user.email", "diffowl@example.test"], { cwd: root });
  return root;
}

async function createMergeRepo(prefix: string): Promise<string> {
  const root = await createGitRepo(prefix);
  await commitFile(root, "shared.txt", "initial\n", "initial");
  await execa("git", ["switch", "-c", "feature"], { cwd: root });
  await commitFile(root, "feature-only.ts", "export const feature = true;\n", "feature");
  await execa("git", ["switch", "main"], { cwd: root });
  await commitFile(root, "main-only.ts", "export const fromMain = true;\n", "main change");
  await execa("git", ["switch", "feature"], { cwd: root });
  return root;
}

async function revParse(root: string, ref: string): Promise<string> {
  return (await execa("git", ["rev-parse", ref], { cwd: root })).stdout;
}

async function commitFile(
  root: string,
  path: string,
  content: string,
  message: string,
): Promise<void> {
  await writeFile(join(root, path), content, "utf-8");
  await execa("git", ["add", path], { cwd: root });
  await execa("git", ["commit", "-m", message], { cwd: root });
}

describe("diff collection under user diff settings", () => {
  // Repo-local config, because the test environment pins the global config. An external driver
  // replaces Git's patch output, and forced color prefixes headers with ANSI escapes even when
  // stdout is a pipe. Either one used to leave `parseDiff` with zero changed files.
  const settings = [
    ["diff.external", "echo EXTERNAL"],
    ["color.ui", "always"],
  ] as const;
  const targets = [
    {
      name: "a commit with a parent",
      collect: async (root: string) => {
        await commitFile(root, "file.txt", "two\n", "change");
        return getCommitDiff("HEAD", root);
      },
    },
    { name: "a root commit", collect: (root: string) => getCommitDiff("HEAD", root) },
    {
      name: "a branch",
      collect: async (root: string) => {
        await execa("git", ["switch", "-c", "feature"], { cwd: root });
        await commitFile(root, "file.txt", "two\n", "change");
        return (await getBranchDiff("main", root)).diff;
      },
    },
    {
      name: "staged changes",
      collect: async (root: string) => {
        await writeFile(join(root, "file.txt"), "two\n", "utf-8");
        await execa("git", ["add", "file.txt"], { cwd: root });
        return getStagedDiff(root);
      },
    },
  ];

  for (const [key, value] of settings) {
    for (const target of targets) {
      it(`parses ${target.name} with ${key}=${value}`, async () => {
        const root = await createGitRepo("diffowl-diff-settings-");
        await commitFile(root, "file.txt", "one\n", "initial");
        await execa("git", ["config", key, value], { cwd: root });

        const result = await target.collect(root);

        expect(result.files.map((file) => file.path)).toEqual(["file.txt"]);
        expect(result.raw).toContain("diff --git a/file.txt b/file.txt");
        expect(result.raw).not.toContain("EXTERNAL");
        expect(result.raw).not.toContain("\u001b[");
      });
    }
  }
});

describe("getStagedDiff timeout", () => {
  it("abandons a staged diff whose textconv driver stalls", async (ctx) => {
    // The bound is enforced by killing git's process tree, and on Windows that kill does not
    // reliably reach the spawned diff driver: the call runs to the driver's own ~10s completion
    // instead of the 300ms bound. Skipped rather than loosened, so the assertion keeps
    // discriminating on POSIX; Claude's 5s hook timeout is the external backstop on Windows.
    ctx.skip(process.platform === "win32", "process-tree kill does not reach git's diff driver");
    // A repository can make `git diff --staged` arbitrarily slow through a textconv or LFS diff
    // driver, and the summary runs this command automatically at session start. Without a timeout
    // the driver's runtime becomes session start's runtime; this pins the bound.
    const root = await mkdtemp(join(tmpdir(), "diffowl-staged-timeout-"));
    tempDirs.push(root);
    await execa("git", ["init"], { cwd: root });
    await execa("git", ["config", "diff.slow.textconv", "sleep 10; cat"], { cwd: root });
    await writeFile(join(root, ".gitattributes"), "*.slow diff=slow\n", "utf-8");
    await writeFile(join(root, "payload.slow"), "content\n", "utf-8");
    await execa("git", ["add", "."], { cwd: root });

    const startedAt = performance.now();
    await expect(getStagedDiff(root, { timeoutMs: 300 })).rejects.toThrow();
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  }, 15_000);

  it("does not impose a timeout when none is requested", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-staged-untimed-"));
    tempDirs.push(root);
    await execa("git", ["init"], { cwd: root });
    await writeFile(join(root, "file.txt"), "content\n", "utf-8");
    await execa("git", ["add", "."], { cwd: root });

    const result = await getStagedDiff(root);
    expect(result.files).toHaveLength(1);
  });
});

describe("planProcessTreeKill", () => {
  // The two timing tests above can only run on the host they run on, so on a POSIX developer
  // machine nothing else proves the Windows leg of this bound still exists. These pin the routing
  // decision itself; the timing tests remain the proof that the chosen mechanism actually works.
  it("signals the process group on POSIX", () => {
    expect(planProcessTreeKill(1234, "linux")).toEqual({ kind: "signal-group", pid: 1234 });
    expect(planProcessTreeKill(1234, "darwin")).toEqual({ kind: "signal-group", pid: 1234 });
  });

  it("kills the parent-PID tree on Windows", () => {
    // `process.kill(-pid)` is a POSIX process-group signal. On Windows it throws, the catch around
    // it swallows the throw, and the bound silently degrades to execa's `timeout` — which a diff
    // driver holding git's stderr pipe outlives (measured on windows-2022: 10.1s against a 300ms
    // timeout, the same number POSIX produced before the group kill was added).
    expect(planProcessTreeKill(1234, "win32")).toEqual({
      kind: "spawn",
      command: "taskkill",
      args: ["/pid", "1234", "/t", "/f"],
    });
  });
});

describe("isDocFile", () => {
  it("does not classify source files by documentation name prefixes", () => {
    expect(isDocFile("README.ts")).toBe(false);
    expect(isDocFile("TODO.go")).toBe(false);
    expect(isDocFile("SECURITY.py")).toBe(false);
    expect(isDocFile("CHANGELOG.tsx")).toBe(false);
  });

  it("returns true for markdown files", () => {
    expect(isDocFile("README.md")).toBe(true);
    expect(isDocFile("docs/guide.md")).toBe(true);
  });

  it("returns true for text files", () => {
    expect(isDocFile("LICENSE.txt")).toBe(true);
    expect(isDocFile("notes.txt")).toBe(true);
  });

  it("returns true for well-known doc filenames", () => {
    expect(isDocFile("LICENSE")).toBe(true);
    expect(isDocFile("LICENSE-MIT")).toBe(true);
    expect(isDocFile("CHANGELOG")).toBe(true);
    expect(isDocFile("CONTRIBUTING.md")).toBe(true);
    expect(isDocFile("CODE_OF_CONDUCT")).toBe(true);
  });

  it("returns false for source files", () => {
    expect(isDocFile("src/index.ts")).toBe(false);
    expect(isDocFile("main.js")).toBe(false);
    expect(isDocFile("package.json")).toBe(false);
  });
});

describe("isDocOnlyDiff", () => {
  it.each(["renamed", "copied"] as const)(
    "distinguishes code %s to a documentation path",
    (status) => {
      const file = {
        path: "docs/example.md",
        oldPath: "src/example.ts",
        status,
        additions: 0,
        deletions: 0,
      };
      expect(isDocOnlyDiff({ files: [file], raw: "", summary: "" })).toBe(status === "copied");
    },
  );

  it("returns false when a documentation-prefixed source file is present", () => {
    expect(
      isDocOnlyDiff({
        files: [
          { path: "README.md", status: "modified", additions: 1, deletions: 1 },
          { path: "README.ts", status: "modified", additions: 1, deletions: 1 },
        ],
        raw: "",
        summary: "",
      }),
    ).toBe(false);
  });

  it("returns true for a realistic docs-only fixture", async () => {
    expect(isDocOnlyDiff(parseDiff(await readFixture("docs-only.diff")))).toBe(true);
  });

  it("returns true when all files are docs", () => {
    const diff = {
      files: [
        { path: "README.md", status: "modified" as const, additions: 2, deletions: 1 },
        { path: "LICENSE", status: "added" as const, additions: 1, deletions: 0 },
      ],
      raw: "",
      summary: "",
    };
    expect(isDocOnlyDiff(diff)).toBe(true);
  });

  it("returns false when any file is not a doc", () => {
    const diff = {
      files: [
        { path: "README.md", status: "modified" as const, additions: 2, deletions: 1 },
        { path: "src/index.ts", status: "modified" as const, additions: 5, deletions: 3 },
      ],
      raw: "",
      summary: "",
    };
    expect(isDocOnlyDiff(diff)).toBe(false);
  });

  it("returns false for an empty diff", () => {
    const diff = { files: [], raw: "", summary: "" };
    expect(isDocOnlyDiff(diff)).toBe(false);
  });
});
