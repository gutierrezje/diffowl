import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { DiffOwlConfigSchema } from "../config.js";
import { currentStagedDiffId, getStagedDiff, openStagedIndex, parseDiff } from "../git/diff.js";
import {
  buildReviewContextFromDiff,
  loadReviewSnapshot,
  renderReviewContext,
  reviewFileFilter,
} from "./context.js";
import { createGitContextSource } from "./context-source.js";

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Git patches in the default review context", () => {
  it.each([
    "GIT_LITERAL_PATHSPECS",
    "GIT_ICASE_PATHSPECS",
    "GIT_GLOB_PATHSPECS",
    "GIT_NOGLOB_PATHSPECS",
  ])("looks up the exact rename source with %s enabled", async (setting) => {
    const { root, git, put } = await createRepository();
    await git("config", "diff.renames", "true");
    await git("config", "core.ignorecase", "false");
    await put("sample", "export const renamed = 1;\n");
    const blob = await git("hash-object", "-w", "sample");
    // Use the index so case-only differences work on every filesystem.
    const names = ["src/A[1].ts", "src/a1.ts", "src/a[1].ts"];
    await execa("git", ["update-index", "--index-info"], {
      cwd: root,
      input: names.map((name) => `100644 ${blob}\t${name}\n`).join(""),
    });
    await git("commit", "-qm", "base");
    await git("read-tree", "--empty");
    await git("update-index", "--add", "--cacheinfo", `100644,${blob},src/excluded.test.ts`);
    await git("commit", "-qm", "move out of scope");

    const nested = join(root, "pkg");
    await mkdir(nested);
    vi.stubEnv(setting, "1");
    const { diff } = await loadReviewSnapshot(
      nested,
      { kind: "last-commit" },
      { includePath: reviewFileFilter(DiffOwlConfigSchema.parse({})) },
    );
    expect(
      diff.files
        .filter((file) => file.status === "deleted")
        .map((file) => file.path)
        .sort(),
    ).toEqual(names);
    expect(diff.diagnostics).toEqual([]);
  });

  it.each([true, false])(
    "preserves distinct non-UTF-8 rename sources (quotePath=%s)",
    async (quotePath) => {
      const { root, git, put } = await createRepository();
      await git("config", "core.quotePath", String(quotePath));
      await git("config", "diff.renames", "true");
      await put("sample", "export const removed = true;\n");
      const first = await git("hash-object", "-w", "sample");
      await put("sample", "export const second = true;\n");
      const second = await git("hash-object", "-w", "sample");
      // Git permits path bytes the host filesystem cannot represent.
      await execa("git", ["update-index", "-z", "--index-info"], {
        cwd: root,
        input: Buffer.concat([
          Buffer.from(`100644 ${first}\tsrc/a`),
          Buffer.from([0xfe]),
          Buffer.from(".ts\0"),
          Buffer.from(`100644 ${second}\tsrc/a`),
          Buffer.from([0xff]),
          Buffer.from(".ts\0"),
        ]),
      });
      await put("other.ts", "export const unrelated = 2;\n");
      await git("add", "other.ts");
      await git("commit", "-qm", "base");
      await git("read-tree", "--empty");
      await git("update-index", "--add", "--cacheinfo", `100644,${first},dist/moved.ts`);
      await git("update-index", "--add", "--cacheinfo", `100644,${second},dist/second.ts`);
      await git("commit", "-qm", "move out of scope");
      const config = DiffOwlConfigSchema.parse({});
      const snapshot = await loadReviewSnapshot(
        root,
        { kind: "base", ref: "HEAD~" },
        { includePath: reviewFileFilter(config) },
      );
      const context = await buildReviewContextFromDiff(snapshot, config, "shallow");
      const rendered = renderReviewContext(context);
      expect(rendered).toContain("-export const removed = true;");
      expect(rendered).toContain("-export const second = true;");
      expect(rendered.match(/-export const unrelated = 2;/g)).toHaveLength(1);
      expect(snapshot.diff.diagnostics).toEqual([]);
    },
  );

  it.each(["original", "deletion", "unrelated"])(
    "keeps known removals when the %s patch exceeds the Git output limit",
    async (large) => {
      const { root, git, put } = await createRepository();
      await git("config", "diff.renames", "true");
      const oversized = ("x".repeat(220) + "\n").repeat(10_000);
      if (large === "unrelated") await put("0.test.ts", oversized);
      const source = large === "unrelated" ? "a\uFFFD.ts" : "a.ts";
      await put(source, large === "deletion" ? oversized : "export const value = 1;\n");
      await git("add", "-A");
      await git("commit", "-qm", "base");
      await git("mv", source, "a.test.ts");
      if (large === "unrelated") await git("mv", "0.test.ts", "1.test.ts");
      await put("z.test.ts", large === "original" ? oversized : "export {};\n");
      await git("add", "-A");
      await git("commit", "-qm", "move out of scope");

      const config = DiffOwlConfigSchema.parse({});
      const snapshot = await loadReviewSnapshot(
        root,
        { kind: "last-commit" },
        { includePath: reviewFileFilter(config) },
      );
      const context = await buildReviewContextFromDiff(snapshot, config, "shallow");
      expect(context.changedFiles.map(({ file }) => file.path)).toEqual([source]);
      if (large === "unrelated") expect(snapshot.diff.diagnostics).toEqual([]);
      else expect(context.degradations).toContainEqual({ code: "diff-output-truncated", count: 1 });
    },
  );

  it("keeps every removal when the old paths exceed a Windows command line", async () => {
    const { root, git, put } = await createRepository();
    await git("config", "diff.renames", "true");
    const names = Array.from({ length: 300 }, (_, i) => `${"x".repeat(105)}-${i}.ts`);
    // Populate the index directly so the test does not need hundreds of files on disk.
    await put("sample", "export const value = 1;\n");
    const blob = await git("hash-object", "-w", "sample");
    await execa("git", ["update-index", "--index-info"], {
      cwd: root,
      input: names.map((name) => `100644 ${blob}\tsrc/${name}\n`).join(""),
    });
    await git("commit", "-qm", "base");
    await git("read-tree", "--empty");
    await git("read-tree", "--prefix=dist/", "HEAD:src");
    await git("commit", "-qm", "move to dist");

    const config = DiffOwlConfigSchema.parse({});
    const { diff } = await loadReviewSnapshot(
      root,
      { kind: "base", ref: "HEAD~" },
      { includePath: reviewFileFilter(config) },
    );
    const deleted = diff.files.filter((file) => file.status === "deleted");
    expect(deleted.map((file) => file.path).sort()).toEqual(
      names.map((name) => `src/${name}`).sort(),
    );
    expect(diff.diagnostics).toEqual([]);
  });

  it.each(["staged", "commit"] as const)(
    "reviews a %s deletion without edits at the excluded rename destination",
    async (kind) => {
      const { root, git, put } = await createRepository();
      await git("config", "diff.renames", "true");
      const original = Array.from(
        { length: 20 },
        (_, i) => `export const value${i} = ${i};\n`,
      ).join("");
      await put("src/old [1].ts", original);
      await put("src/consumer.ts", "import { value19 } from './old [1].js';\n");
      await put("src/ordinary.ts", "export const ordinary = true;\n");
      await git("add", "-A");
      await git("commit", "-qm", "base");
      await git("mv", "src/old [1].ts", "src/new.test.ts");
      await git("rm", "src/ordinary.ts");
      await put("src/new.test.ts", original + "export const excluded = true;\n");
      await git("add", "-A");
      if (kind === "commit") await git("commit", "-qm", "rename with edits");
      const target = kind === "commit" ? ({ kind, ref: "HEAD" } as const) : ({ kind } as const);
      const originalDiff = await loadReviewSnapshot(root, target);
      expect(originalDiff.diff.files).toContainEqual(
        expect.objectContaining({ status: "renamed" }),
      );
      const config = DiffOwlConfigSchema.parse({});
      const indexBefore = await git("ls-files", "--stage", "-z");
      const hooks = join(root, ".git", "hooks");
      await mkdir(hooks, { recursive: true });
      await git("config", "core.hooksPath", hooks);
      await writeFile(join(hooks, "post-index-change"), "#!/bin/sh\necho changed > hook-ran\n", {
        mode: 0o755,
      });
      const index = kind === "staged" ? await openStagedIndex(root) : undefined;
      if (index) onTestFinished(index.dispose);
      const snapshot = await loadReviewSnapshot(root, target, {
        includePath: reviewFileFilter(config),
        indexFile: index?.path,
      });
      await expect(readFile(join(root, "hook-ran"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await git("ls-files", "--stage", "-z")).toEqual(indexBefore);
      if (kind === "staged") {
        const id = await currentStagedDiffId(root, new AbortController().signal);
        expect(snapshot.source).toMatchObject({ kind: "git-index", pinned: { stagedDiffId: id } });
      }
      expect(snapshot.diff.raw).toBe(originalDiff.diff.raw);
      const context = await buildReviewContextFromDiff(snapshot, config);
      expect(context.changedFiles.map(({ file }) => file.path).sort()).toEqual([
        "src/old [1].ts",
        "src/ordinary.ts",
      ]);
      const rendered = renderReviewContext(context);
      expect(rendered).toContain("-export const value19 = 19;");
      expect(rendered.match(/-export const ordinary = true;/g)).toHaveLength(1);
      expect(rendered).toContain("src/consumer.ts");
      expect(rendered).not.toContain("export const excluded");
    },
  );

  it("matches whole filenames with spaces and Unicode in source and build paths", async () => {
    const { root, git, put } = await createRepository();
    await put("src/include.cpp", '#include "Price Rules.h"\n#include <lib/会計.h>\n');
    await put(
      "src/unrelated.cpp",
      '#include "Old Price Rules.h"\n#include "前会計.h"\n#include "Price Rules.h.bak"\n',
    );
    await put("CMakeLists.txt", 'add_library(app "src/Price Rules.h" "src/会計.h")\n');
    await put("Makefile", "app: src/会計.h\n");
    await put(
      "BUILD.bazel",
      'cc_library(hdrs = ["//src:会計.h", "//src:Old Price Rules.h", ":Price Rules.h", "//other:Price Rules.h"])\n',
    );
    await git("add", ".");
    await git("commit", "-qm", "base");
    await put("src/Price Rules.h", "int amount();\n");
    await put("src/会計.h", "int total();\n");
    await git("add", ".");
    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    const context = await buildReviewContextFromDiff(snapshot, DiffOwlConfigSchema.parse({}));
    expect(
      Object.fromEntries(context.relatedFiles.map((file) => [file.path, file.reason])),
    ).toEqual({
      "src/include.cpp": "Mentions Price Rules.h, 会計.h",
      "CMakeLists.txt": "Mentions Price Rules.h, 会計.h",
      Makefile: "Mentions 会計.h",
      "BUILD.bazel": "Mentions 会計.h",
    });
  });

  it("matches a package-local Bazel label without accepting a longer target", async () => {
    const { root, git, put } = await createRepository();
    await put("BUILD", 'cc_library(srcs = [":widget.cc"])\n');
    await put(
      "BUILD.bazel",
      'cc_library(srcs = [":old-widget.cc", "//other:widget.cc", "@vendor//:widget.cc"])\n',
    );
    await git("add", ".");
    await git("commit", "-qm", "base");
    await put("widget.cc", "int version = 1;\n");
    await git("add", ".");
    const context = await buildReviewContextFromDiff(
      await loadReviewSnapshot(root, { kind: "staged" }),
      DiffOwlConfigSchema.parse({}),
    );
    expect(context.relatedFiles.map((file) => file.path)).toEqual(["BUILD"]);
  });

  it("resolves shorthand and explicit main-repository Bazel labels within their packages", async () => {
    const { root, git, put } = await createRepository();
    await put(
      "BUILD",
      'cc_library(srcs = ["@//lib:price.cc", "@@//lib:rules.cc"], deps = ["//src/widget"])\n',
    );
    await put(
      "BUILD.bazel",
      'cc_library(srcs = ["price.cc", "other/rules.cc"], deps = ["//vendor/widget", "@other//src/widget"])\n',
    );
    await git("add", ".");
    await git("commit", "-qm", "base");
    for (const source of ["lib/price.cc", "lib/rules.cc", "src/widget/widget.cc"]) {
      await put(source, "int version = 1;\n");
    }
    await git("add", ".");
    const context = await buildReviewContextFromDiff(
      await loadReviewSnapshot(root, { kind: "staged" }),
      DiffOwlConfigSchema.parse({}),
    );
    expect(context.relatedFiles.map(({ path, reason }) => [path, reason])).toEqual([
      ["BUILD", "Mentions price.cc, rules.cc, widget"],
    ]);
  });

  it.each([false, true])(
    "uses staged workspace boundaries and wildcard directories (symlink marker: %s)",
    async (linked) => {
      const { root, git, put } = await createRepository();
      const module = 'module(name = "tools")\n';
      await put("tools/MODULE.bazel", linked ? "root.bazel" : module);
      if (linked) await put("tools/root.bazel", module);
      await put("tools/BUILD", 'cc_library(deps = ["//lib/widget"])\n');
      await put("tools/lib/BUILD.bazel", 'cc_library(hdrs = glob(["*/config.h"]))\n');
      await put("tools/lib/BUILD", 'cc_library(hdrs = glob(["vendor/*/config.h"]))\n');
      await put("tools/BUILD.bazel", 'cc_library(hdrs = glob(["*/config.h"]))\n');
      await put("tools/lib/linux/link.cc", "config.h");
      await git("add", ".");
      // Set Git modes directly so the fixture also works without OS symlink privileges.
      for (const path of linked
        ? ["tools/MODULE.bazel", "tools/lib/linux/link.cc"]
        : ["tools/lib/linux/link.cc"]) {
        const blob = await git("rev-parse", ":" + path);
        await git("update-index", "--cacheinfo", "120000," + blob + "," + path);
      }
      await git("commit", "-qm", "base");
      await put("tools/lib/widget/widget.cc", "int version = 1;\n");
      await put("tools/lib/linux/config.h", "int platform();\n");
      await git("add", "tools/lib/widget/widget.cc", "tools/lib/linux/config.h");
      await rm(join(root, "tools/MODULE.bazel"));
      const context = await buildReviewContextFromDiff(
        await loadReviewSnapshot(root, { kind: "staged" }),
        DiffOwlConfigSchema.parse({}),
      );
      expect(
        Object.fromEntries(context.relatedFiles.map(({ path, reason }) => [path, reason])),
      ).toEqual({
        "tools/BUILD": "Mentions widget",
        "tools/lib/BUILD.bazel": "Mentions config.h",
      });
    },
  );

  it("matches wildcard directories relative to a package with punctuation", async () => {
    const { root, git, put } = await createRepository();
    await put(
      "c++/BUILD",
      'cc_library(hdrs = glob(["**/linux-*/config.h", "**/version.h"]), srcs = glob(["@scope/*/main.cc"]))\n',
    );
    await put("c++/BUILD.bazel", 'cc_library(hdrs = glob(["**/win-*/config.h"]))\n');
    await git("add", ".");
    await git("commit", "-qm", "base");
    await put("c++/arch/linux-arm/config.h", "int platform();\n");
    await put("c++/version.h", "int version();\n");
    await put("c++/@scope/lib/main.cc", "int main() {}\n");
    await git("add", ".");
    const context = await buildReviewContextFromDiff(
      await loadReviewSnapshot(root, { kind: "staged" }),
      DiffOwlConfigSchema.parse({}),
    );
    expect(context.relatedFiles.map(({ path, reason }) => [path, reason])).toEqual([
      ["c++/BUILD", "Mentions config.h, version.h, main.cc"],
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "matches a literal asterisk in a Bazel target",
    async () => {
      const { root, git, put } = await createRepository();
      await put("pkg/BUILD", 'cc_library(srcs = [":a*b.cc"])\n');
      await put("pkg/BUILD.bazel", 'cc_library(srcs = [":*.cc"])\n');
      await git("add", ".");
      await git("commit", "-qm", "base");
      await put("pkg/a*b.cc", "int version = 1;\n");
      await git("add", ".");
      const context = await buildReviewContextFromDiff(
        await loadReviewSnapshot(root, { kind: "staged" }),
        DiffOwlConfigSchema.parse({}),
      );
      expect(context.relatedFiles.map(({ path, reason }) => [path, reason])).toEqual([
        ["pkg/BUILD", "Mentions a*b.cc"],
      ]);
    },
  );

  it("rejects a nonmatching directory with repeated wildcards", async () => {
    const { root, git, put } = await createRepository();
    await put("BUILD", 'cc_library(hdrs = glob(["' + "a*".repeat(14) + 'b/config.h"]))\n');
    await git("add", ".");
    await git("commit", "-qm", "base");
    await put("a".repeat(55) + "c/config.h", "int platform();\n");
    await git("add", ".");
    const context = await buildReviewContextFromDiff(
      await loadReviewSnapshot(root, { kind: "staged" }),
      DiffOwlConfigSchema.parse({}),
    );
    expect(context.relatedFiles).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("pairs tests with the literal Git path", async () => {
    const { root, git, put } = await createRepository();
    await put("src/price.test.cc", "unrelated\n");
    await put("src\\price.test.cc", "related\n");
    await git("add", ".");
    await git("commit", "-qm", "base");
    await put("src\\price.cc", "int price();\n");
    await git("add", ".");
    const context = await buildReviewContextFromDiff(
      await loadReviewSnapshot(root, { kind: "staged" }),
      DiffOwlConfigSchema.parse({}),
    );
    expect(context.relatedFiles.map(({ path }) => path)).toEqual(["src\\price.test.cc"]);
  });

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

      // Compare file identities and statuses with Git's independent name-status output.
      const statuses = { added: "A", deleted: "D", modified: "M", renamed: "R", copied: "C" };
      let remaining = (
        await git("diff", "--cached", "--name-status", "-z", "--find-renames")
      ).replace(/(^|\0)R\d+\0/g, "$1R\0");
      for (const file of snapshot.diff.files) {
        const paths = "oldPath" in file ? [file.oldPath, file.path] : [file.path];
        const record = [statuses[file.status], ...paths, ""].join("\0");
        expect(remaining).toContain(record);
        remaining = remaining.replace(record, "");
        const textEdit = !file.path.endsWith(".bin") && file.path !== "src/add empty.ts";
        expect([file.additions, file.deletions]).toEqual(textEdit ? [1, 1] : [0, 0]);
      }
      expect(remaining).toBe("");
      for (const path of [...modified, ...renames.map(([, destination]) => destination)]) {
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

  it("rejects an index-only prefix of a nonempty addition or deletion", async () => {
    const { root, git, put } = await createRepository();
    await put("file", "content\n");
    await git("add", "-A");
    const added = await getStagedDiff(root);
    await git("commit", "--quiet", "-m", "base");
    await rm(join(root, "file"));
    await git("add", "-A");
    const deleted = await getStagedDiff(root);
    for (const { raw } of [added, deleted]) {
      const end = raw.indexOf("\n--- ");
      expect(end).toBeGreaterThan(0);
      expect(parseDiff(raw.slice(0, end + 1), ["Git diff output exceeded 2 MB"]).files).toEqual([]);
    }
  });

  it("checks an abbreviated empty file against Git at the collection limit", async () => {
    const { root, put, git } = await createRepository();
    await git("config", "core.abbrev", "12");
    await put("a", "x\n");
    await put("b", "");
    await put("c", "outside the buffer\n");
    await git("add", "-A");
    const sample = await getStagedDiff(root);
    const cutoff = sample.raw.indexOf("diff --git a/c b/c");
    expect(cutoff).toBeGreaterThan(0);
    await put("a", "x".repeat(2 * 1024 * 1024 - cutoff + 1) + "\n");
    await git("add", "a");
    const result = await getStagedDiff(root);
    expect(result.diagnostics).toBeDefined();
    expect(result.files.map((file) => file.path)).toEqual(["a", "b"]);
  });

  it("keeps empty-file changes through the last complete index line", async () => {
    const { root, git } = await createRepository();
    await writeFile(join(root, "empty file.ts"), "");
    await git("add", "-A");
    const added = await git("diff", "--cached", "--patch", "--full-index");
    const abbreviated = await git("diff", "--cached", "--patch", "--abbrev=4");
    const diagnostics = ["Git diff output exceeded 2 MB"];
    expect(parseDiff(abbreviated + "\n", diagnostics).files).toEqual([]);
    expect(parseDiff(added + "\n", diagnostics).files).toEqual([
      { path: "empty file.ts", status: "added", additions: 0, deletions: 0 },
    ]);
    await git("commit", "--quiet", "-m", "base");
    await rm(join(root, "empty file.ts"));
    await git("add", "-A");
    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    expect(await git("diff", "--cached", "--name-status")).toBe("D\tempty file.ts");
    expect(snapshot.diff.files).toEqual([
      { path: "empty file.ts", status: "deleted", additions: 0, deletions: 0 },
    ]);
    const deleted = await git("diff", "--cached", "--patch", "--full-index");
    expect(parseDiff(deleted + "\ndi", diagnostics).files).toEqual(snapshot.diff.files);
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

  it.each([false, true])(
    "includes bounded destination content for pure copies and hunks for edited copies, edited=%s",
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
      expect(copy).toEqual({
        path: "new file.txt",
        oldPath: "old file.txt",
        status: "copied",
        additions: edited ? 1 : 0,
        deletions: edited ? 1 : 0,
      });
      const context = await buildReviewContextFromDiff(snapshot, DiffOwlConfigSchema.parse({}));
      expect(renderReviewContext(context)).toContain("copy to new file.txt");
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

  it("anchors deletion-only edits to the destination of a copy with an ambiguous Git header", async () => {
    const { root, git, put } = await createRepository();
    await git("config", "diff.renames", "copies");
    const original = [
      "export function validate(value: number) {",
      "  const normalized = value + 1;",
      '  if (!normalized) throw new Error("invalid");',
      "  return normalized;",
      "}",
      "",
      "export function stable() {",
      "  return 42;",
      "}",
      "",
    ].join("\n");
    await put("src/old b/part.ts", original);
    await git("add", "-A");
    await git("commit", "--quiet", "-m", "base");
    await put("src/old b/part.ts", original + "// source changed\n");
    await put(
      "src/new b/part.ts",
      original.replace('  if (!normalized) throw new Error("invalid");\n', ""),
    );
    await git("add", "-A");

    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    const context = await buildReviewContextFromDiff(snapshot, DiffOwlConfigSchema.parse({}));
    const copy = context.changedFiles.find((file) => file.file.path === "src/new b/part.ts");
    expect(copy?.file.status).toBe("copied");
    expect(copy?.changedLines).toEqual([]);
    expect(copy?.astSymbols.map((symbol) => symbol.name)).toEqual(["validate"]);
  });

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

    const partial = snapshot.diff.raw.slice(0, snapshot.diff.raw.indexOf("+target") + 3);
    const truncated = parseDiff(partial, ["Git diff output exceeded 2 MB"]);
    expect(truncated.files).toEqual([
      { path: "type-change", status: "modified", additions: 0, deletions: 1 },
    ]);
    expect(truncated.patches?.[0]?.raw).toContain("new file mode 120000");
    expect(truncated.patches?.[0]?.raw).not.toContain("\n+ta");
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
      await mkdir(join(root, "nested"));
      await writeFile(join(root, "new sub1"), "not a gitlink\n");
      await git("add", "--", "new sub1");
      await git("update-index", "--add", "--cacheinfo", `160000,${first},old sub`);
      await git("commit", "--quiet", "-m", "base");
      if (operation === "rename") await git("update-index", "--force-remove", "old sub");
      else await git("update-index", "--cacheinfo", `160000,${second},old sub`);
      await git("update-index", "--add", "--cacheinfo", `160000,${first},new sub[1]`);
      const patch = await git("diff", "--cached", "--patch");
      expect(patch).toContain(`${operation} to new sub[1]`);
      expect(
        patch.split(`diff --git a/old sub b/new sub`)[1]?.split("diff --git ")[0],
      ).not.toContain("160000");

      const staged = await loadReviewSnapshot(join(root, "nested"), { kind: "staged" });
      const stagedContext = await buildReviewContextFromDiff(staged, DiffOwlConfigSchema.parse({}));
      expect(stagedContext.degradations).toEqual([]);
      expect(
        stagedContext.changedFiles.find((file) => file.file.path === "new sub[1]")?.content,
      ).toEqual({
        status: "skipped",
        reason: "Git submodule",
      });

      await git("commit", "--quiet", "-m", "change");
      const commit = await git("rev-parse", "HEAD");
      await git("update-index", "--force-remove", "new sub[1]");
      const pinned = await loadReviewSnapshot(join(root, "nested"), {
        kind: "commit",
        ref: commit,
      });
      const pinnedContext = await buildReviewContextFromDiff(pinned, DiffOwlConfigSchema.parse({}));
      expect(pinnedContext.degradations).toEqual([]);
      expect(
        pinnedContext.changedFiles.find((file) => file.file.path === "new sub[1]")?.content,
      ).toEqual({
        status: "skipped",
        reason: "Git submodule",
      });
    },
  );

  it("keeps a confirmed mode change even when the first changed line is incomplete", async () => {
    const { git, put } = await createRepository();
    await put("script", "original\n");
    await git("add", "-A");
    await git("update-index", "--chmod=-x", "script");
    await git("commit", "--quiet", "-m", "base");
    await put("script", "replacement\n");
    await git("add", "-A");
    await git("update-index", "--chmod=+x", "script");
    const patch = await git("diff", "--cached", "--patch");
    const partial = patch.slice(0, patch.indexOf("-original") + 3);
    const result = parseDiff(partial, ["Git diff output exceeded 2 MB"]);
    expect(result.files).toEqual([
      { path: "script", status: "modified", additions: 0, deletions: 0 },
    ]);
    expect(result.patches?.[0]?.raw).toContain("new mode 100755");
    expect(result.patches?.[0]?.raw).not.toContain("\n-or");
  });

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
      uncovered: true,
    });
    expect(context.degradations).toContainEqual({ code: "changed-file-unavailable", count: 1 });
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
