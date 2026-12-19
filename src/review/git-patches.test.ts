import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { DiffOwlConfigSchema } from "../config.js";
import { getStagedDiff, parseDiff } from "../git/diff.js";
import { buildReviewContextFromDiff, loadReviewSnapshot, renderReviewContext } from "./context.js";
import { createGitContextSource } from "./context-source.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Git patches in the default review context", () => {
  it.each([true, false])(
    "preserves selected patches and Git metadata with quotePath=%s",
    async (quotePath) => {
      const { root, git, put } = await createRepository();
      const original = (label: string) =>
        Array.from({ length: 30 }, (_, index) =>
          index === 4 ? `--OLD_${label}` : `${label} line ${index + 1}`,
        ).join("\n") + "\n";
      const edited = (label: string) => original(label).replace(`--OLD_${label}`, `++NEW_${label}`);
      const renames = [
        ["src/old name.ts", "src/new name.ts", "RENAME"],
        ["src/old b/part.ts", "src/new b/part.ts", "AMBIGUOUS"],
      ] as const;
      const modified = ["src/my file.ts", "src/same b/part.ts", "src/café.ts"];
      if (process.platform !== "win32") modified.push('src/tab\tand quote".ts');

      await git("config", "core.quotePath", String(quotePath));
      await git("config", "diff.renames", "true");
      for (const [oldPath, , label] of renames) await put(oldPath, original(label));
      for (const [index, path] of modified.entries()) await put(path, original(`MOD${index}`));
      await put("src/excluded file.ts", original("EXCLUDED"));
      await put("src/remove.bin", Buffer.from([0, 1, 2, 3]));
      await put("src/change.bin", Buffer.from([0, 4, 5, 6]));
      await git("add", "-A");
      await git("commit", "--quiet", "-m", "base");

      for (const [oldPath, newPath, label] of renames) {
        await mkdir(dirname(join(root, newPath)), { recursive: true });
        await rename(join(root, oldPath), join(root, newPath));
        await put(newPath, edited(label));
      }
      for (const [index, path] of modified.entries()) await put(path, edited(`MOD${index}`));
      await put("src/excluded file.ts", edited("EXCLUDED"));
      await rm(join(root, "src/remove.bin"));
      await put("src/change.bin", Buffer.from([0, 4, 5, 7]));
      await put("src/add.bin", Buffer.from([0, 42, 43]));
      await put("src/add empty.ts", "");
      await git("add", "-A");

      const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
      const context = await buildReviewContextFromDiff(
        snapshot,
        DiffOwlConfigSchema.parse({ exclude: ["src/excluded*"] }),
        "default",
      );

      // Git's NUL-delimited name-status and numstat output are independent of patch parsing.
      const expected = await gitMetadata(git);
      expect([...snapshot.diff.files].sort((a, b) => a.path.localeCompare(b.path))).toEqual(
        [...expected].sort((a, b) => a.path.localeCompare(b.path)),
      );
      for (const [, path] of renames) {
        expect(context.changedFiles.find((file) => file.file.path === path)?.changedLines).toEqual([
          5,
        ]);
      }
      for (const path of modified) {
        expect(context.changedFiles.find((file) => file.file.path === path)?.changedLines).toEqual([
          5,
        ]);
      }
      const patch = await git(
        "diff",
        "--cached",
        "--patch",
        "--no-ext-diff",
        "--no-color",
        "--find-renames",
      );
      const sections = patch.split(/(?=^diff --git )/m).filter(Boolean);
      const selected = sections.filter((section) => !section.includes("++NEW_EXCLUDED"));
      const rendered = renderReviewContext(context);
      const renderedDiff = rendered.split("### Diff\n```diff\n")[1]?.split("\n```")[0];
      expect(renderedDiff).toBe(selected.join("").trimEnd());
      expect(renderedDiff).not.toContain("++NEW_EXCLUDED");
      expect(context.skippedFiles.map((file) => file.path)).toEqual(["src/excluded file.ts"]);
    },
  );

  it("recognizes a deleted empty file even when Git emits no file markers", async () => {
    const { root, git } = await createRepository();
    await writeFile(join(root, "empty file.ts"), "");
    await git("add", "-A");
    await git("commit", "--quiet", "-m", "base");
    await rm(join(root, "empty file.ts"));
    await git("add", "-A");
    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    expect(await git("diff", "--cached", "--name-status")).toBe("D\tempty file.ts");
    expect(snapshot.diff.files).toEqual([
      { path: "empty file.ts", status: "deleted", additions: 0, deletions: 0 },
    ]);
  });

  it("preserves Markdown fence characters in the actual patch", async () => {
    const { root, git } = await createRepository();
    await writeFile(join(root, "notes.md"), "before\n");
    await git("add", "-A");
    await git("commit", "--quiet", "-m", "base");
    await writeFile(join(root, "notes.md"), "```ts\ncode\n```\nprefix\rdiff --git a/fake b/fake\n");
    await git("add", "-A");
    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    const context = await buildReviewContextFromDiff(snapshot, DiffOwlConfigSchema.parse({}));
    const patch = await git("diff", "--cached", "--patch");
    const rendered = renderReviewContext(context);

    expect(rendered).toContain("### Diff\n````diff\n" + patch + "\n````");
  });

  it("identifies copies when Git is configured to detect them", async () => {
    const { root, git } = await createRepository();
    await git("config", "diff.renames", "copies");
    const original = Array.from({ length: 30 }, (_, index) => `line ${index}\n`).join("");
    await writeFile(join(root, "old file.ts"), original);
    await git("add", "-A");
    await git("commit", "--quiet", "-m", "base");
    await writeFile(join(root, "new file.ts"), original);
    await writeFile(join(root, "old file.ts"), original.replace("line 10", "changed 10"));
    await git("add", "-A");
    expect(await git("diff", "--cached", "--name-status")).toContain(
      "C100\told file.ts\tnew file.ts",
    );
    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });

    expect(snapshot.diff.files).toContainEqual({
      path: "new file.ts",
      oldPath: "old file.ts",
      status: "copied",
      additions: 0,
      deletions: 0,
    });
    const context = await buildReviewContextFromDiff(snapshot, DiffOwlConfigSchema.parse({}));
    expect(renderReviewContext(context)).toContain("copy to new file.ts");
  });

  it.each([false, true])(
    "includes bounded destination content for a metadata-only copy, edited=%s",
    async (edited) => {
      const { root, git, put } = await createRepository();
      await git("config", "diff.renames", "copies");
      const original = Array.from({ length: 1_200 }, (_, index) => `original line ${index}\n`).join(
        "",
      );
      await put("old file.txt", original);
      await git("add", "-A");
      await git("commit", "--quiet", "-m", "base");
      await put(
        "new file.txt",
        edited ? original.replace("original line 500", "changed line 500") : original,
      );
      await put("old file.txt", original + "source change\n");
      await git("add", "-A");

      const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
      const copy = snapshot.diff.files.find((file) => file.path === "new file.txt");
      expect(copy?.status).toBe("copied");
      expect(copy?.additions).toBe(edited ? 1 : 0);
      const context = await buildReviewContextFromDiff(snapshot, DiffOwlConfigSchema.parse({}));
      const content = context.changedFiles.find(
        (file) => file.file.path === "new file.txt",
      )?.content;
      expect(content).toMatchObject({ status: "loaded", render: edited ? "diff-only" : "full" });
      const section = renderReviewContext(context)
        .split("### File Context: new file.txt")[1]
        ?.split("### File Context:")[0];
      if (edited) expect(section).not.toContain("original line 0\n");
      else {
        expect(section).toContain("original line 0\n");
        expect(section).toContain("[truncated ");
        expect(context.degradations).toContainEqual({ code: "changed-file-truncated", count: 1 });
      }
    },
  );

  it.skipIf(process.platform === "win32")("keeps both patches for a file type change", async () => {
    const { root, git } = await createRepository();
    await writeFile(join(root, "type-change"), "original\n");
    await git("add", "-A");
    await git("commit", "--quiet", "-m", "base");
    await rm(join(root, "type-change"));
    await symlink("target", join(root, "type-change"));
    await git("add", "-A");
    expect(await git("diff", "--cached", "--name-status")).toBe("T\ttype-change");
    expect(await git("diff", "--cached", "--numstat")).toBe("1\t1\ttype-change");
    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    expect(snapshot.diff.files).toEqual([
      { path: "type-change", status: "modified", additions: 1, deletions: 1 },
    ]);
    const context = await buildReviewContextFromDiff(snapshot, DiffOwlConfigSchema.parse({}));
    expect(context.changedFiles[0]?.changedLines).toEqual([1]);
    const rendered = renderReviewContext(context);
    expect(rendered).toContain("-original");
    expect(rendered).toContain("+target");
  });

  it("includes gitlink patches even when submodule display is configured as log", async () => {
    const { root, git } = await createRepository();
    // Submodule commits normally live in a different object database.
    const first = "1".repeat(40);
    const second = "2".repeat(40);
    await git("update-index", "--add", "--cacheinfo", `160000,${first},sub`);
    await git("commit", "--quiet", "-m", "add gitlink");
    await git("update-index", "--cacheinfo", `160000,${second},sub`);
    await git("config", "diff.submodule", "log");
    await git("config", "diff.ignoreSubmodules", "all");
    expect(await git("diff", "--cached", "--patch", "--ignore-submodules=none")).toContain(
      "Submodule sub",
    );

    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    expect(snapshot.diff.files).toEqual([
      { path: "sub", status: "modified", additions: 1, deletions: 1 },
    ]);
    expect(snapshot.diff.raw).toContain(`-Subproject commit ${first}`);
    expect(snapshot.diff.raw).toContain(`+Subproject commit ${second}`);
    const context = await buildReviewContextFromDiff(snapshot, DiffOwlConfigSchema.parse({}));
    expect(context.degradations).toEqual([]);
    expect(context.changedFiles[0]?.content).toEqual({
      status: "skipped",
      reason: "Git submodule",
    });
    expect(renderReviewContext(context)).toContain(`+Subproject commit ${second}`);
  });

  it("keeps repository paths with custom prefixes and relative diffs from a subdirectory", async () => {
    const { root, git, put } = await createRepository();
    await git("config", "diff.srcPrefix", "OLD/");
    await git("config", "diff.dstPrefix", "NEW/");
    await git("config", "diff.relative", "true");
    await put("my file.ts", "before\n");
    await put("nested/inside.ts", "before\n");
    await git("add", "-A");
    await git("commit", "--quiet", "-m", "base");
    await put("my file.ts", "after\n");
    await put("nested/inside.ts", "after\n");
    await git("add", "-A");
    expect(await git("diff", "--cached", "--patch")).toContain(
      "diff --git OLD/my file.ts NEW/my file.ts",
    );
    expect(await git("-C", "nested", "diff", "--cached", "--patch")).not.toContain("my file.ts");

    const nested = await getStagedDiff(join(root, "nested"));
    expect(nested.files).toEqual([
      { path: "my file.ts", status: "modified", additions: 1, deletions: 1 },
      { path: "nested/inside.ts", status: "modified", additions: 1, deletions: 1 },
    ]);

    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    expect(snapshot.diff.files).toEqual([
      { path: "my file.ts", status: "modified", additions: 1, deletions: 1 },
      { path: "nested/inside.ts", status: "modified", additions: 1, deletions: 1 },
    ]);
    const context = await buildReviewContextFromDiff(snapshot, DiffOwlConfigSchema.parse({}));
    expect(renderReviewContext(context)).toContain(
      await git(
        "diff",
        "--cached",
        "--patch",
        "--no-relative",
        "--src-prefix=a/",
        "--dst-prefix=b/",
      ),
    );
  });

  it.each(["rename", "copy"] as const)(
    "does not interpret a truncated %s destination as a complete path",
    async (operation) => {
      const { root, git, put } = await createRepository();
      await git("config", "diff.renames", operation === "copy" ? "copies" : "true");
      const original = Array.from({ length: 30 }, (_, index) => `line ${index}\n`).join("");
      await put("a-kept.ts", "before\n");
      await put("old name.ts", original);
      await git("add", "-A");
      await git("commit", "--quiet", "-m", "base");
      await put("a-kept.ts", "after\n");
      if (operation === "rename")
        await rename(join(root, "old name.ts"), join(root, "new name.ts"));
      else {
        await put("new name.ts", original);
        await put("old name.ts", original.replace("line 10", "changed 10"));
      }
      await git("add", "-A");
      const patch = await git("diff", "--cached", "--patch");
      const destination = `\n${operation} to `;
      const offset = patch.indexOf(destination);
      expect(offset).toBeGreaterThan(0);
      const raw = patch.slice(0, offset + destination.length + "new n".length);
      const diagnostics = ["Git diff output exceeded 2 MB"];
      const parsed = parseDiff(raw, diagnostics);

      expect(parsed.raw).toBe(raw);
      expect(parsed.diagnostics).toEqual(diagnostics);
      expect(parsed.files.map((file) => file.path)).toEqual(["a-kept.ts"]);
      expect(parsed.patches?.[0]?.raw).not.toContain(`diff --git a/old name.ts`);

      const beforeMetadata = patch.slice(
        0,
        patch.indexOf("\nsimilarity index", patch.indexOf("diff --git a/old name.ts")),
      );
      expect(parseDiff(beforeMetadata, diagnostics).files.map((file) => file.path)).toEqual([
        "a-kept.ts",
      ]);

      const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
      const context = await buildReviewContextFromDiff(snapshot, DiffOwlConfigSchema.parse({}));
      expect(context.degradations).toEqual([]);
      expect(
        context.changedFiles.find((file) => file.file.path === "new name.ts")?.content.status,
      ).toBe("loaded");
    },
  );

  it.each(["rename", "copy"] as const)(
    "resolves mode-less gitlink %s from the index and pinned commit",
    async (operation) => {
      const { root, git } = await createRepository();
      await git("config", "diff.renames", operation === "copy" ? "copies" : "true");
      const first = "1".repeat(40);
      const second = "2".repeat(40);
      await git("update-index", "--add", "--cacheinfo", `160000,${first},old sub`);
      await git("commit", "--quiet", "-m", "base");
      if (operation === "rename") await git("update-index", "--force-remove", "old sub");
      else await git("update-index", "--cacheinfo", `160000,${second},old sub`);
      await git("update-index", "--add", "--cacheinfo", `160000,${first},new sub`);
      const patch = await git("diff", "--cached", "--patch");
      expect(patch).toContain(`${operation} to new sub`);
      expect(
        patch.split(`diff --git a/old sub b/new sub`)[1]?.split("diff --git ")[0],
      ).not.toContain("160000");

      const staged = await loadReviewSnapshot(root, { kind: "staged" });
      const stagedContext = await buildReviewContextFromDiff(staged, DiffOwlConfigSchema.parse({}));
      expect(stagedContext.degradations).toEqual([]);
      expect(
        stagedContext.changedFiles.find((file) => file.file.path === "new sub")?.content,
      ).toEqual({
        status: "skipped",
        reason: "Git submodule",
      });

      await git("commit", "--quiet", "-m", "change");
      const commit = await git("rev-parse", "HEAD");
      await git("update-index", "--force-remove", "new sub");
      const pinned = await loadReviewSnapshot(root, { kind: "commit", ref: commit });
      const pinnedContext = await buildReviewContextFromDiff(pinned, DiffOwlConfigSchema.parse({}));
      expect(pinnedContext.degradations).toEqual([]);
      expect(
        pinnedContext.changedFiles.find((file) => file.file.path === "new sub")?.content,
      ).toEqual({
        status: "skipped",
        reason: "Git submodule",
      });
    },
  );

  it("does not mistake mode headers for proof of a truncated rename path", async () => {
    const { root, git, put } = await createRepository();
    await put("x", "unchanged content\n");
    await git("add", "-A");
    await git("commit", "--quiet", "-m", "base");
    await put("y b/x b/y", "unchanged content\n");
    await rm(join(root, "x"));
    await git("add", "-A");
    await git("update-index", "--chmod=+x", "y b/x b/y");
    const patch = await git("diff", "--cached", "--patch");
    const cutoff = patch.indexOf("\nsimilarity index");
    expect(cutoff).toBeGreaterThan(0);
    const raw = patch.slice(0, cutoff + 1);
    expect(raw).toContain("diff --git a/x b/y b/x b/y\nold mode 100644\nnew mode 100755\n");

    const parsed = parseDiff(raw, ["Git diff output exceeded 2 MB"]);
    expect(parsed.raw).toBe(raw);
    expect(parsed.files).toEqual([]);
  });

  it("preserves Git's final newline so a complete rename destination survives truncation", async () => {
    const { root, git, put } = await createRepository();
    await put("old name", "content\n");
    await git("add", "-A");
    await git("commit", "--quiet", "-m", "base");
    await rename(join(root, "old name"), join(root, "new name"));
    await git("add", "-A");
    const diff = await getStagedDiff(root);
    expect(diff.raw.endsWith("\n")).toBe(true);
    expect(diff.raw).toContain("rename to new name\n");
    expect(parseDiff(diff.raw, ["Git diff output exceeded 2 MB"]).files).toEqual([
      { path: "new name", oldPath: "old name", status: "renamed", additions: 0, deletions: 0 },
    ]);
  });

  it("keeps unrelated files when a moved file's Git mode lookup fails", async () => {
    const { root, git, put } = await createRepository();
    await put("old name", "content\n");
    await put("kept.txt", "before\n");
    await git("add", "-A");
    await git("commit", "--quiet", "-m", "base");
    await rename(join(root, "old name"), join(root, "new name"));
    await put("kept.txt", "after\n");
    await git("add", "-A");
    await git("commit", "--quiet", "-m", "change");
    const snapshot = await loadReviewSnapshot(root, { kind: "commit", ref: "HEAD" });
    const badSource = createGitContextSource(root, { kind: "commit", sha: "0".repeat(40) });
    snapshot.source = { ...snapshot.source, fileModes: badSource.fileModes! };

    const context = await buildReviewContextFromDiff(
      snapshot,
      DiffOwlConfigSchema.parse({}),
      "shallow",
    );
    expect(context.changedFiles.find((file) => file.file.path === "kept.txt")?.content.status).toBe(
      "loaded",
    );
    expect(context.changedFiles.find((file) => file.file.path === "new name")?.content).toEqual({
      status: "skipped",
      reason: "Git file mode unavailable",
    });
    expect(context.degradations).toContainEqual({ code: "changed-file-unavailable", count: 1 });
  });

  it("looks up literal root-relative gitlink paths from a subdirectory and pinned tree", async () => {
    const { root, git, put } = await createRepository();
    await mkdir(join(root, "nested"));
    const path = "sub[1]";
    await put("sub1", "not a gitlink\n");
    await git("add", "--", "sub1");
    await git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},${path}`);
    await git("commit", "--quiet", "-m", "base");
    const commit = await git("rev-parse", "HEAD");
    const index = createGitContextSource(join(root, "nested"), { kind: "staged" });
    const pinned = createGitContextSource(join(root, "nested"), { kind: "commit", sha: commit });

    expect(Object.fromEntries((await index.fileModes?.([path, "sub1"])) ?? [])).toEqual({
      [path]: "160000",
      sub1: "100644",
    });
    await git("update-index", "--force-remove", "--", path);
    expect(Object.fromEntries((await pinned.fileModes?.([path, "sub1"])) ?? [])).toEqual({
      [path]: "160000",
      sub1: "100644",
    });
  });
});

async function createRepository() {
  const root = await mkdtemp(join(tmpdir(), "diffowl-patches-"));
  roots.push(root);
  const git = async (...args: string[]) =>
    (
      await execa(
        "git",
        [
          "-c",
          "user.name=DiffOwl Test",
          "-c",
          "user.email=diffowl@example.test",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: root },
      )
    ).stdout;
  const put = async (path: string, content: string | Buffer) => {
    const fullPath = join(root, path);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content);
  };
  await git("init", "--quiet", "-b", "main");
  return { root, git, put };
}

async function gitMetadata(git: (...args: string[]) => Promise<string>) {
  const names = (await git("diff", "--cached", "--name-status", "-z", "--find-renames")).split(
    "\0",
  );
  const stats = (await git("diff", "--cached", "--numstat", "-z", "--find-renames")).split("\0");
  const counts = new Map<string, { additions: number; deletions: number }>();
  for (let index = 0; index < stats.length - 1; index++) {
    const record = stats[index]!.match(/^([-\d]+)\t([-\d]+)\t([\s\S]*)$/);
    if (!record) throw new Error("Invalid Git numstat record");
    const [, added, deleted, path] = record;
    const destination = path === "" ? stats[(index += 2)] : path;
    if (!destination) throw new Error("Invalid Git numstat record");
    counts.set(destination, {
      additions: added === "-" ? 0 : Number(added),
      deletions: deleted === "-" ? 0 : Number(deleted),
    });
  }
  const files = [];
  for (let index = 0; index < names.length - 1; index++) {
    const status = names[index]!;
    const source = names[++index]!;
    const path = status.startsWith("R") ? names[++index]! : source;
    const count = counts.get(path);
    if (!count) throw new Error(`No Git numstat for ${path}`);
    if (status.startsWith("R")) {
      files.push({ path, oldPath: source, status: "renamed", ...count });
    } else {
      const kind =
        status === "A" ? "added" : status === "D" ? "deleted" : status === "M" ? "modified" : null;
      if (!kind) throw new Error(`Unexpected Git status: ${status}`);
      files.push({ path, status: kind, ...count });
    }
  }
  return files;
}
