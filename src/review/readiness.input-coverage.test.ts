import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getReadiness } from "./readiness.js";
import {
  git,
  pipelineReview,
  readManifest,
  recordHead,
  root,
  useReadinessRepository,
  warnings,
} from "./readiness.test-support.js";

describe("review readiness", () => {
  useReadinessRepository();

  it("accepts a large README with a tiny edit when only bounded related test context is truncated", async () => {
    const readme = `# Review guide\n${"Context line.\n".repeat(2_000)}`;
    await writeFile(join(root, "README.md"), readme);
    await writeFile(
      join(root, "README.test.md"),
      `# Related fixture\n${"Fixture line.\n".repeat(600)}`,
    );
    await git("add", "README.md", "README.test.md");
    await git("commit", "-m", "add large review guide");
    await git("branch", "-f", "main", "HEAD");
    await writeFile(
      join(root, "README.md"),
      readme.replace("# Review guide", "# Updated review guide"),
    );
    await git("add", "README.md");
    await git("commit", "-m", "update review guide");
    await recordHead();

    const pipeline = await pipelineReview();
    expect(pipeline.kind).toBe("completed");
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([{ code: "related-file-truncated", count: 1 }]),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      reason: "ready",
    });
  });

  it("accepts a large changed plain-text file when its bounded file input is truncated", async () => {
    const notes = `${Array.from({ length: 180 }, (_, index) => `line ${index} ${"x".repeat(80)}`).join("\n")}\n`;
    await writeFile(join(root, "large-notes.txt"), notes);
    await git("add", "large-notes.txt");
    await git("commit", "-m", "add large notes fixture");
    await git("branch", "-f", "main", "HEAD");
    const changedNotes = `${Array.from(
      { length: 180 },
      (_, index) => `line ${index} ${index < 100 ? "y" : "x"}${"x".repeat(79)}`,
    ).join("\n")}\n`;
    await writeFile(join(root, "large-notes.txt"), changedNotes);
    await git("add", "large-notes.txt");
    await git("commit", "-m", "change large notes fixture");
    await recordHead();

    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([{ code: "changed-file-truncated", count: 1 }]),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      reason: "ready",
    });
  });

  it("accepts a complete default diff beyond the former rendering limit", async () => {
    const changedLines = Array.from(
      { length: 8_000 },
      (_, index) => `line ${index} ${"x".repeat(16)}`,
    );
    await writeFile(join(root, "README.md"), `${changedLines.join("\n")}\n`);
    await git("add", "README.md");
    await git("commit", "-m", "large changed diff");
    await recordHead();
    const pipeline = await pipelineReview();
    expect(pipeline.kind).toBe("completed");
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).not.toContainEqual(
      { code: "render-diff-truncated", count: 1 },
    );
    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect(result).toMatchObject({ result: "ready", reason: "ready" });
  });

  it("does not turn a successful review with a truncated shallow diff into complete coverage", async () => {
    await writeFile(join(root, ".diffowl.yml"), "context:\n  depth: shallow\n");
    await git("add", ".diffowl.yml");
    const changedLines = Array.from(
      { length: 8_000 },
      (_, index) => `line ${index} ${"x".repeat(16)}`,
    );
    await writeFile(join(root, "README.md"), `${changedLines.join("\n")}\n`);
    await git("add", "README.md");
    await git("commit", "-m", "large changed diff");
    await recordHead();
    const pipeline = await pipelineReview();
    expect(pipeline.kind).toBe("completed");
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([{ code: "render-diff-truncated", count: 1 }]),
    );
    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect(result).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
    expect(result.diagnostic).toEqual(expect.stringContaining("render-diff-truncated"));
    expect(result.diagnostic).toEqual(expect.stringContaining(pipeline.persisted.reviewId));
  });

  it("does not turn a successful review with a collection-truncated diff into complete coverage", async () => {
    const changedLines = Array.from(
      { length: 80_000 },
      (_, index) => `line ${index} ${"x".repeat(32)}`,
    );
    // Git truncates the lockfile, which sorts after README.md; the rendered input stays small.
    await writeFile(join(root, "README.md"), "reviewable change\n");
    await writeFile(join(root, "package-lock.json"), `${changedLines.join("\n")}\n`);
    await git("add", "README.md", "package-lock.json");
    await git("commit", "-m", "large changed diff");
    await recordHead();
    const pipeline = await pipelineReview();
    expect(pipeline.kind).toBe("completed");
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([{ code: "diff-output-truncated", count: 1 }]),
    );
    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect(result).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
    expect(result.diagnostic).toEqual(expect.stringContaining("diff-output-truncated"));
    expect(result.diagnostic).toEqual(expect.stringContaining(pipeline.persisted.reviewId));
  });

  it("accepts a complete reference inventory beyond the excerpt budget", async () => {
    await writeFile(join(root, "popular.ts"), "export const popularValue = 1;\n");
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        writeFile(
          join(root, `consumer-${index}.ts`),
          "import { popularValue } from './popular.js';\nexport const value = popularValue;\n",
        ),
      ),
    );
    await git("add", ".");
    await git("commit", "-m", "add importers");
    await git("branch", "-f", "main", "HEAD");
    await writeFile(join(root, "popular.ts"), "export const popularValue = 2;\n");
    await git("add", "popular.ts");
    await git("commit", "-m", "change popular export");
    await recordHead();

    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).not.toContainEqual(
      expect.objectContaining({ code: "impact-index-results-truncated" }),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      reason: "ready",
    });
  });

  it("accepts a long changed symbol when only bounded AST excerpts are truncated", async () => {
    const longFunction = `export function reviewFixture() {\n  const contextValue = 1;\n${"  // context padding\n".repeat(500)}  return contextValue;\n}\n`;
    await writeFile(join(root, "large-review.ts"), longFunction);
    await git("add", "large-review.ts");
    await git("commit", "-m", "add long review fixture");
    await git("branch", "-f", "main", "HEAD");
    await writeFile(
      join(root, "large-review.ts"),
      longFunction.replace("return contextValue", "return contextValue + 1"),
    );
    await git("add", "large-review.ts");
    await git("commit", "-m", "adjust long review fixture");
    await recordHead();

    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([
        { code: "ast-symbol-truncated", count: 1 },
        { code: "render-ast-symbol-truncated", count: 1 },
      ]),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      reason: "ready",
    });
  });

  it("accepts shallow bounded file and symbol excerpts when the complete diff remains available", async () => {
    await writeFile(join(root, ".diffowl.yml"), "context:\n  depth: shallow\n");
    const notes = `${Array.from({ length: 90 }, (_, index) => `line ${index} ${"x".repeat(60)}`).join("\n")}\n`;
    const functions = Array.from(
      { length: 8 },
      (_, index) => `export function review${index}() {\n  return ${index};\n}\n`,
    ).join("");
    await writeFile(join(root, "notes.txt"), notes);
    await writeFile(join(root, "many-functions.ts"), functions);
    await git("add", ".diffowl.yml", "notes.txt", "many-functions.ts");
    await git("commit", "-m", "add shallow review fixtures");
    await git("branch", "-f", "main", "HEAD");
    const changedNotes = `${Array.from(
      { length: 90 },
      (_, index) => `line ${index} ${index < 50 ? "y" : "x"}${"x".repeat(59)}`,
    ).join("\n")}\n`;
    const changedFunctions = Array.from(
      { length: 8 },
      (_, index) => `export function review${index}() {\n  return ${index + 1};\n}\n`,
    ).join("");
    await writeFile(join(root, "notes.txt"), changedNotes);
    await writeFile(join(root, "many-functions.ts"), changedFunctions);
    await git("add", "notes.txt", "many-functions.ts");
    await git("commit", "-m", "change shallow review fixtures");
    await recordHead();

    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([
        { code: "render-file-truncated", count: 1 },
        { code: "render-ast-symbol-omitted", count: 3 },
      ]),
    );
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      reason: "ready",
    });
  });

  it("keeps required unavailable changed input out of complete coverage", async () => {
    const largeInput = "context line\n".repeat(45_000);
    await writeFile(join(root, "large-input.ts"), largeInput);
    await git("add", "large-input.ts");
    await git("commit", "-m", "add large input fixture");
    await git("branch", "-f", "main", "HEAD");
    await writeFile(
      join(root, "large-input.ts"),
      largeInput.replace("context line", "updated line"),
    );
    await git("add", "large-input.ts");
    await git("commit", "-m", "update large input fixture");
    await recordHead();
    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");

    const result = await getReadiness({ projectRoot: root, base: "main" });
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toEqual(
      expect.arrayContaining([{ code: "changed-file-unavailable", count: 1 }]),
    );
    expect(result).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
    expect(result.diagnostic).toEqual(expect.stringContaining("changed-file-unavailable"));
    expect(result.diagnostic).toEqual(expect.stringContaining(pipeline.persisted.reviewId));
  });

  describe("when Git does not print the whole change to a text file", () => {
    const lines = Array.from({ length: 400 }, (_, index) => `// line ${index}`);
    const large = `${lines.join("\n")}\n`;
    const changedLarge = large.replace("// line 200\n", "// CHANGED\n");

    async function commitBase(files: Record<string, string>) {
      for (const [path, content] of Object.entries(files))
        await writeFile(join(root, path), content);
      await git("add", ".");
      await git("commit", "-m", "add fixtures");
      await git("branch", "-f", "main", "HEAD");
    }

    async function reviewChange() {
      await git("add", ".");
      await git("commit", "-m", "change fixtures");
      const patch = await git("diff", "main", "HEAD");
      let context = "";
      const pipeline = await pipelineReview([], undefined, undefined, async (_, __, rendered) => {
        context = rendered ?? "";
      });
      if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
      const readiness = await getReadiness({ projectRoot: root, base: "main" });
      const report = await readFile(pipeline.reportPath, "utf8");
      return { patch, context, readiness, report };
    }

    it.each([
      {
        change: "a modified file marked -diff",
        attributes: "a.ts -diff\n",
        before: { "a.ts": large },
        after: { "a.ts": changedLarge },
      },
      {
        change: "an added file marked -diff",
        attributes: "a.ts -diff\n",
        before: {},
        after: { "a.ts": large },
      },
      {
        change: "a binary file replaced by text",
        attributes: "",
        before: { "a.ts": "\0binary\n" },
        after: { "a.ts": large },
      },
    ])("blocks $change until Git shows its hunks", async ({ attributes, before, after }) => {
      await commitBase({ ".gitattributes": attributes, ...before });
      for (const [path, content] of Object.entries(after))
        await writeFile(join(root, path), content);

      const { patch, context, readiness, report } = await reviewChange();
      expect(patch).toMatch(/^Binary files .* differ$/m);
      expect(context).not.toContain("the diff already shows the changed hunks");
      expect(report).toContain(`"a.ts"\` (Git's diff does not show the whole change`);
      expect(warnings).toEqual([
        expect.stringContaining(`"a.ts"\` (Git's diff does not show the whole change`),
      ]);
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
      expect(readiness.diagnostic).toContain("changed-file-unavailable=1");

      await mkdir(join(root, ".git", "info"), { recursive: true });
      await writeFile(join(root, ".git", "info", "attributes"), "a.ts diff\n");
      await pipelineReview();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
    });

    it("blocks a file that is renamed and edited", async () => {
      await commitBase({ ".gitattributes": "*.ts -diff\n", "a.ts": large });
      await git("mv", "a.ts", "b.ts");
      await writeFile(join(root, "b.ts"), changedLarge);

      const { patch, readiness } = await reviewChange();
      expect(patch).toContain("rename to b.ts");
      expect(patch).toContain("Binary files a/a.ts and b/b.ts differ");
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
    });

    it("blocks edits a textconv driver hides behind a mode change or rename", async () => {
      await git("config", "diff.constant.textconv", "echo same; :");
      await commitBase({
        ".gitattributes": "*.ts diff=constant\n",
        "mode.ts": large,
        "old.ts": `${large}// moved\n`,
      });
      await git("mv", "old.ts", "new.ts");
      await writeFile(join(root, "new.ts"), `${changedLarge}// moved\n`);
      await writeFile(join(root, "mode.ts"), changedLarge);
      await git("update-index", "--chmod=+x", "mode.ts");
      await chmod(join(root, "mode.ts"), 0o755);

      const { patch, readiness, report } = await reviewChange();
      expect(patch).toContain("new mode 100755");
      expect(patch).toContain("rename to new.ts");
      expect(patch).not.toMatch(/^(@@|Binary files) /m);
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
      expect(readiness.diagnostic).toContain("changed-file-unavailable=2");
      expect(report).toContain(`"mode.ts"\` (Git's diff does not show the whole change`);
      expect(report).toContain(`"new.ts"\` (Git's diff does not show the whole change`);
    });

    it.each([
      { driver: "drops a line", textconv: "sed /secret/d" },
      { driver: "rewrites a line", textconv: "sed s/eval.*/redacted/" },
    ])("blocks an edit when a textconv driver $driver", async ({ textconv }) => {
      await git("config", "diff.partial.textconv", textconv);
      await commitBase({ ".gitattributes": "*.ts diff=partial\n", "a.ts": large });
      await writeFile(join(root, "a.ts"), `${changedLarge}const secret = eval(input);\n`);

      const { patch, context, readiness, report } = await reviewChange();
      expect(patch).toContain("+// CHANGED");
      expect(context).toContain("+// CHANGED");
      expect(context).not.toContain("eval(input)");
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
      expect(report).toContain(`"a.ts"\` (Git's diff does not show the whole change`);
    });

    it("blocks an edit when GIT_CONFIG hides the textconv driver from git config", async () => {
      await git("config", "diff.partial.textconv", "sed /secret/d");
      await commitBase({ ".gitattributes": "*.ts diff=partial\n", "a.ts": large });
      await writeFile(join(root, "a.ts"), `${changedLarge}const secret = eval(input);\n`);
      // Only `git config` reads this variable, so `git diff` still runs the driver.
      const otherConfig = join(root, ".git", "other-config");
      await writeFile(otherConfig, "");
      vi.stubEnv("GIT_CONFIG", otherConfig);
      try {
        const { patch, readiness } = await reviewChange();
        expect(patch).not.toContain("eval(input)");
        expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("blocks only the file whose unconverted patch the output limit cut short", async () => {
      await git("config", "diff.partial.textconv", "sed /secret/d");
      await commitBase({
        ".gitattributes": "*.ts diff=partial\n",
        "b.ts": large,
        "z.ts": large,
        "zz.ts": `${large}// moved\n`,
      });
      await writeFile(join(root, "b.ts"), changedLarge);
      await git("mv", "zz.ts", "zzz.ts");
      await writeFile(
        join(root, "z.ts"),
        `${large.replace("// line 20\n", "// CHANGED\n")}const secret = eval(input);\n`,
      );
      // An excluded file fills the unconverted diff, so the output limit falls inside the second
      // hunk header of z.ts. What remains of that patch equals the driver's version.
      const cut = 32 * 1024 * 1024 - 8;
      const fillTo = async (padding: number) => {
        const filler = `// secret ${"x".repeat(989)}\n`.repeat(33_000);
        await writeFile(join(root, "a.test.ts"), `${filler}// secret ${"x".repeat(padding)}\n`);
        await git("add", ".");
        const raw = await git("diff", "--cached", "--stat", "--patch", "--no-textconv", "main");
        return raw.indexOf("\n@@", raw.lastIndexOf("+// CHANGED"));
      };
      expect(await fillTo(cut - (await fillTo(0)))).toBe(cut);

      const { context, readiness } = await reviewChange();
      expect(context).toContain("+// CHANGED");
      expect(context).not.toContain("eval(input)");
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
      expect(readiness.diagnostic).toContain("changed-file-unavailable=1");
    });

    it("accepts other files when a driver shrinks a diff beyond the review limit", async () => {
      await git("config", "diff.partial.textconv", "sed /secret/d");
      await commitBase({ ".gitattributes": "*.test.ts diff=partial\n", "z.ts": large });
      await writeFile(join(root, "a.test.ts"), `// secret ${"x".repeat(3 * 1024 * 1024)}\n`);
      await writeFile(join(root, "z.ts"), changedLarge);

      const { context, readiness } = await reviewChange();
      expect(context).toContain("+// CHANGED");
      expect(readiness).toMatchObject({ result: "ready", reason: "ready" });
    });

    it("accepts files a textconv driver leaves alone or that are shown in full", async () => {
      await git("config", "diff.partial.textconv", "sed /secret/d");
      await commitBase({
        ".gitattributes": "*.ts diff=partial\n",
        "large.ts": large,
        "small.ts": "export const small = 1;\n",
      });
      await writeFile(join(root, "large.ts"), changedLarge);
      await writeFile(join(root, "small.ts"), "export const small = 2;\nconst secret = 1;\n");

      const { patch, context, readiness } = await reviewChange();
      expect(patch).not.toContain("const secret");
      expect(context).toContain("const secret = 1;");
      expect(context).toContain("+// CHANGED");
      expect(readiness).toMatchObject({ result: "ready", reason: "ready" });
    });

    it("names a file that is also too large to read", async () => {
      const huge = "// line\n".repeat(80_000);
      await commitBase({ ".gitattributes": "*.ts -diff\n", "huge.ts": huge });
      await writeFile(join(root, "huge.ts"), `${huge}// changed\n`);

      const { readiness, report } = await reviewChange();
      expect(report).toContain('"huge.ts"` (file too large for context');
      expect(readiness).toMatchObject({ result: "not-ready", reason: "incomplete-coverage" });
    });

    it("accepts changes that are complete without hunks", async () => {
      await commitBase({
        ".gitattributes": "*.ts -diff\n",
        "renamed.ts": large,
        "mode.ts": changedLarge,
        "small.ts": "export const small = 1;\n",
        "emptied.ts": `${large}// emptied\n`,
      });
      await git("mv", "renamed.ts", "moved.ts");
      await git("update-index", "--chmod=+x", "mode.ts");
      await chmod(join(root, "mode.ts"), 0o755);
      await writeFile(join(root, "small.ts"), "export const small = 2;\n");
      await writeFile(join(root, "emptied.ts"), "");
      await writeFile(join(root, "empty.ts"), "");

      const { patch, context, readiness } = await reviewChange();
      expect(patch).toContain("rename to moved.ts");
      expect(patch).toContain("new mode 100755");
      expect(patch).toContain("Binary files a/small.ts and b/small.ts differ");
      expect(context).toContain("export const small = 2;");
      expect(readiness).toMatchObject({ result: "ready", reason: "ready" });
    });
  });

  // Real image headers contain a NUL within the first few bytes.
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const largeGif = Buffer.concat([Buffer.from("GIF89a\0"), Buffer.alloc(600 * 1024, 0x55)]);

  it("covers binary files alongside code and records that their contents were not reviewed", async () => {
    await writeFile(join(root, "og-image.png"), png);
    await writeFile(join(root, "demo.gif"), largeGif);
    await git("add", ".");
    await git("commit", "-m", "add images");
    await recordHead();

    let prompt = "";
    const pipeline = await pipelineReview([], undefined, root, async (_, __, context = "") => {
      prompt = context;
    });
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
      coverage: { checkpoint_review_id: pipeline.persisted.reviewId },
    });

    expect(prompt).toContain("+export const price = 12;");
    for (const path of ["og-image.png", "demo.gif"]) {
      expect(prompt).toContain(
        `### File Context: ${path}\nStatus: added; additions: 0; deletions: 0\n\n_Binary file: raw contents not shown._`,
      );
    }
    expect(await readFile(pipeline.reportPath, "utf8")).toContain(
      'Raw binary contents were not reviewed: `"demo.gif"`, `"og-image.png"`',
    );
  });

  it("exempts binary files but blocks hidden text changes in the same review", async () => {
    await git("config", "diff.word.textconv", "echo converted; cksum <");
    await writeFile(join(root, ".gitattributes"), "*.docx diff=word\na.ts -diff\n");
    await writeFile(join(root, "og-image.png"), png);
    await writeFile(join(root, "guide.docx"), Buffer.from("PK\x03\x04\0\0", "latin1"));
    await writeFile(join(root, "a.ts"), "// line\n".repeat(400));
    await git("add", ".");
    await git("commit", "-m", "add image, document, and hidden source");
    await recordHead();

    let prompt = "";
    const pipeline = await pipelineReview([], undefined, root, async (_, __, context = "") => {
      prompt = context;
    });
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect(prompt).toContain("+converted");
    const report = await readFile(pipeline.reportPath, "utf8");
    expect(report).toContain(
      'Raw binary contents were not reviewed: `"guide.docx"`, `"og-image.png"`',
    );
    expect(warnings).toEqual([
      expect.stringMatching(/^Changed files this review could not cover: `"a\.ts"` \([^`]*\)$/),
    ]);
    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toContainEqual({
      code: "changed-file-unavailable",
      count: 1,
    });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "not-ready",
      reason: "incomplete-coverage",
    });
  });

  it("keeps a changed runnable binary out of complete coverage when an image is exempt", async () => {
    await writeFile(join(root, "og-image.png"), png);
    await writeFile(join(root, "parser.wasm"), Buffer.from("\0asm\x01\0\0\0", "latin1"));
    await git("add", ".");
    await git("commit", "-m", "add image and module");
    await recordHead();
    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");

    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toContainEqual({
      code: "changed-file-unavailable",
      count: 1,
    });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "not-ready",
      reason: "incomplete-coverage",
    });
  });

  it("covers a branch that only modifies, moves, and deletes binary files", async () => {
    for (const name of ["modified.png", "moved.png", "deleted.png"]) {
      await writeFile(join(root, name), Buffer.concat([png, Buffer.from(name)]));
    }
    await git("add", ".");
    await git("commit", "-m", "add images");
    await git("branch", "-f", "main", "HEAD");
    await writeFile(join(root, "modified.png"), largeGif);
    await git("mv", "moved.png", "renamed.png");
    await git("rm", "deleted.png");
    await git("commit", "-am", "change images");
    await recordHead();

    let prompt = "";
    const pipeline = await pipelineReview([], undefined, root, async (_, __, context = "") => {
      prompt = context;
    });
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "ready",
    });
    for (const path of ["modified.png", "renamed.png", "deleted.png"]) {
      expect(prompt).toContain(`### File Context: ${path}`);
    }
    expect(await readFile(pipeline.reportPath, "utf8")).toContain(
      'Raw binary contents were not reviewed: `"modified.png"`, `"renamed.png"`',
    );
  });

  it.each([
    ["UTF-16 text", "notes.txt", Buffer.from("\ufeffDrop the users table.\n", "utf16le")],
    ["UTF-16 text without a byte-order mark", "plain.txt", Buffer.from("Drop it.\n", "utf16le")],
    ["a shell script containing a NUL byte", "deploy.sh", Buffer.from("# \0\nrm -rf build\n")],
    ["a build file containing a NUL byte", "Makefile", Buffer.from("all:\n\techo \0\n")],
    [
      "a file that Git shows as text despite a late NUL byte",
      "late.pdf",
      Buffer.from(`${"text\n".repeat(2_000)}\0`),
    ],
    ["source code containing a NUL byte", "query.ts", Buffer.from('export const q = "\0";\n')],
    [
      "oversized source code containing a NUL byte",
      "large.ts",
      Buffer.from(`export const q = "\0";\n${"// padding\n".repeat(60_000)}`),
    ],
  ])("keeps %s out of complete coverage", async (_, path, content) => {
    await writeFile(join(root, path), content);
    await git("add", ".");
    await git("commit", "-m", "add unreadable text");
    await recordHead();
    const pipeline = await pipelineReview();
    if (pipeline.kind !== "completed") throw new Error("Pipeline review did not complete.");

    expect((await readManifest(pipeline.persisted.reviewId))?.degradationCounts).toContainEqual({
      code: "changed-file-unavailable",
      count: 1,
    });
    expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
      result: "not-ready",
      reason: "incomplete-coverage",
    });
  });
});
