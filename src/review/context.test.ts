import { existsSync } from "node:fs";
import { mkdtemp, rm, utimes, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import typescript from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openStagedIndex, parseDiff } from "../git/diff.js";
import { resetSharedDiffOwlDirForTests } from "../git/state-root.js";
import * as moduleBindings from "./ast/module-bindings.js";
import {
  buildReviewContext,
  buildReviewContextFromDiff,
  loadReviewSnapshot,
  renderReviewContext,
  renderReviewContextDocument,
} from "./context.js";
import type { ReviewContextSource } from "./context-source.js";
import type { DiffOwlConfig } from "../config.js";

const originalCwd = process.cwd();
let tempDirs: string[] = [];

afterEach(async () => {
  process.chdir(originalCwd);
  resetSharedDiffOwlDirForTests();
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs = [];
});

const config: DiffOwlConfig = {
  server: {
    port: 4096,
    auto_start: true,
  },
  context: {
    depth: "default",
  },
  retention: {
    hook_log_kb: 1024,
    failed_execution_days: 14,
    failed_execution_limit: 200,
  },
  gate: {
    fail_on_findings: false,
  },
  publish: { attribution: true },
  timeout: 300,
  min_confidence: "medium",
  include: ["**/*"],
  exclude: [],
  rules: [],
  focus: [],
  skip_doc_only: false,
  verbose: false,
};

describe("loadTypescript", () => {
  it("loads DiffOwl's TypeScript dependency before a reviewed project's package", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    await mkdir(join(root, "node_modules", "typescript"), { recursive: true });
    await writeFile(join(root, "package.json"), "{}\n", "utf-8");
    await writeFile(
      join(root, "node_modules", "typescript", "package.json"),
      JSON.stringify({ name: "typescript", version: "0.0.0-fake", main: "index.js" }),
      "utf-8",
    );
    await writeFile(
      join(root, "node_modules", "typescript", "index.js"),
      "module.exports = { version: '0.0.0-fake' };\n",
      "utf-8",
    );
    process.chdir(root);
    vi.resetModules();

    const { loadTypescript } = await import("./ast/load-typescript.js");

    expect(loadTypescript()?.version).toBe(typescript.version);
  });
});

describe("buildReviewContext", () => {
  it("aborts a stalled import index after ten seconds and records a timeout diagnostic", async () => {
    const root = await createGitRepository();
    vi.useFakeTimers();
    process.chdir(root);

    let unblock!: () => void;
    const blockedRead = new Promise<void>((resolve) => (unblock = resolve));
    let observedSignal: AbortSignal | undefined;
    const content = "export const value = 1;\n";
    const source: ReviewContextSource = {
      kind: "git-index",
      async read() {
        return { status: "loaded", content };
      },
      async readStart() {
        return undefined;
      },
      async listModules(signal) {
        observedSignal = signal;
        return new Map([["src/value.ts", "a".repeat(40)]]);
      },
      readModules(_entries, _maxBytes, _signal) {
        return (async function* () {
          await blockedRead;
          yield { path: "src/value.ts", status: "loaded", content };
        })();
      },
    };

    const contextPromise = buildReviewContextFromDiff(
      {
        root,
        target: { kind: "staged" },
        source,
        diff: {
          raw: "",
          summary: "~ src/value.ts (+1/-1)",
          files: [{ path: "src/value.ts", status: "modified", additions: 1, deletions: 1 }],
        },
      },
      config,
    );

    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(observedSignal?.aborted).toBe(true);
      unblock();
      const context = await contextPromise;

      expect(context.references).toEqual([]);
      expect(context.diagnostics).toContain(
        "TypeScript import index timed out after 10 seconds; review continued without reference context.",
      );
      expect(context.degradations).toContainEqual({
        code: "impact-index-timeout",
        count: 1,
      });
    } finally {
      unblock();
      vi.useRealTimers();
    }
  });

  it("renders merge diffs and maps resolved result lines", async () => {
    const root = await createGitRepository();
    await writeFile(join(root, "example.ts"), 'export const value = "base";\n', "utf-8");
    await commitAll(root, "base");
    await execa("git", ["branch", "side"], { cwd: root });

    await writeFile(join(root, "example.ts"), 'export const value = "main";\n', "utf-8");
    await commitAll(root, "main");
    await execa("git", ["checkout", "side"], { cwd: root });
    await writeFile(join(root, "example.ts"), 'export const value = "side";\n', "utf-8");
    await commitAll(root, "side");
    await execa("git", ["checkout", "-"], { cwd: root });
    await expect(execa("git", ["merge", "side"], { cwd: root })).rejects.toThrow();
    await writeFile(join(root, "example.ts"), 'export const value = "resolved";\n', "utf-8");
    await commitAll(root, "resolve merge");
    const { stdout: mergeCommit } = await execa("git", ["rev-parse", "HEAD"], { cwd: root });
    const { stdout: firstParent } = await execa("git", ["rev-parse", "HEAD^1"], { cwd: root });

    process.chdir(root);
    const snapshot = await loadReviewSnapshot(root, {
      kind: "commit",
      ref: mergeCommit.trim(),
    });
    const context = await buildReviewContextFromDiff(snapshot, config, "shallow");
    const rendered = renderReviewContext(context);

    expect(snapshot.baseCommit).toBe(firstParent.trim());
    expect(snapshot.targetCommit).toBe(mergeCommit.trim());
    expect(context.diff.files).toContainEqual(
      expect.objectContaining({ path: "example.ts", status: "modified" }),
    );
    expect(context.changedFiles[0]!.changedLines).toContain(1);
    expect(rendered).toMatch(
      /diff --(?:(?:cc|combined) example\.ts|git a\/example\.ts b\/example\.ts)/,
    );
    expect(rendered).toMatch(/\+{1,2}export const value = "resolved";/);
    expect(rendered).toContain("Changed AST symbols");
  });

  // #165/#169 reviewed main's incoming changes here; #242 deliberately narrows a merge commit to
  // what the merge itself changed, because a branch's merged-in base history is already reviewed.
  it("reviews only the merge's own resolution when it merges base history", async () => {
    const root = await createGitRepository();
    await writeFile(join(root, "pnpm-lock.yaml"), "base\n", "utf-8");
    await commitAll(root, "base");
    const { stdout: baseBranch } = await execa("git", ["branch", "--show-current"], { cwd: root });
    await execa("git", ["switch", "-c", "feature"], { cwd: root });
    await writeFile(join(root, "pnpm-lock.yaml"), "feature\n", "utf-8");
    await writeFile(join(root, "feature-only.ts"), "export const feature = true;\n", "utf-8");
    await commitAll(root, "feature");
    await execa("git", ["switch", baseBranch], { cwd: root });
    await writeFile(join(root, "pnpm-lock.yaml"), "main\n", "utf-8");
    await writeFile(join(root, "main-only.ts"), "export const fromMain = true;\n", "utf-8");
    await commitAll(root, "main");
    await execa("git", ["switch", "feature"], { cwd: root });
    await expect(execa("git", ["merge", baseBranch], { cwd: root })).rejects.toThrow();
    await writeFile(join(root, "pnpm-lock.yaml"), "resolved\n", "utf-8");
    await commitAll(root, "resolve merge");

    process.chdir(root);
    const context = await buildReviewContext({ kind: "commit", ref: "HEAD" }, config, "shallow");

    expect(context.changedFiles).toEqual([]);
    expect(context.skippedFiles.map((file) => file.path)).toEqual(["pnpm-lock.yaml"]);
    expect(context.diagnostics.join("\n")).toContain("automatic merge of its parents");
    expect(context.degradations).toEqual([]);
  });

  it("renders synthetic diff --combined sections", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    const reexport = 'export { price } from "./fees.js";';
    await writeFile(
      join(root, "example.ts"),
      `export const value = "resolved";\n${reexport}\n`,
      "utf-8",
    );
    const raw = [
      "diff --combined example.ts",
      "index 1111111,2222222..3333333",
      "--- a/example.ts",
      "+++ b/example.ts",
      "@@@ -1,1 -1,1 +1,2 @@@",
      '- export const value = "main";',
      ' -export const value = "side";',
      '++export const value = "resolved";',
      `++${reexport}`,
    ].join("\n");

    const context = await buildReviewContextFromDiff(
      {
        root,
        target: { kind: "commit", ref: "HEAD" },
        diff: {
          raw,
          summary: "~ example.ts (+2/-2)",
          files: [{ path: "example.ts", status: "modified", additions: 2, deletions: 2 }],
        },
      },
      config,
      "shallow",
    );
    const rendered = renderReviewContext(context);

    expect(context.changedFiles[0]!.changedLines).toEqual([1, 2]);
    expect(context.changedFiles[0]!.changedExports).toContain("price");
    expect(rendered).toContain("diff --combined example.ts");
    expect(rendered).toContain('++export const value = "resolved";');
  });

  it.each([
    { previous: "const", expected: ["value"] },
    { previous: "let", expected: ["value", "untouched"] },
  ])(
    "attributes a shared $previous prefix to the right declaration in a merge",
    async ({ previous, expected }) => {
      const root = await createGitRepository();
      await writeFile(join(root, "api.ts"), "export const value = 3,\n  untouched = 0;\n");
      const raw = [
        "diff --cc api.ts",
        "index 5eb16d5,ae139e9..a75ee88",
        "--- a/api.ts",
        "+++ b/api.ts",
        "@@@ -1,3 -1,2 +1,2 @@@",
        "- export const obsolete = 0;",
        `- export ${previous} value = 1,`,
        ` -export ${previous} value = 2,`,
        "++export const value = 3,",
        "    untouched = 0;",
      ].join("\n");
      const context = await buildReviewContextFromDiff(
        { root, target: { kind: "commit", ref: "HEAD" }, diff: parseDiff(raw) },
        config,
        "shallow",
      );
      expect(context.changedFiles[0]?.astSymbols.map((symbol) => symbol.name)).toEqual(expected);
    },
  );

  it.each(["const value = 3,", "export\nconst value = 3,"])(
    "keeps a shared prefix inherited from one parent in an insertion-only hunk (%s)",
    async (statement) => {
      const root = await createGitRepository();
      await writeFile(join(root, "api.ts"), `${statement}\n  untouched = 0;\n// merged\n`);
      const inherited = statement.split("\n").map((line) => " +" + line);
      const raw = [
        "diff --cc api.ts",
        "--- a/api.ts",
        "+++ b/api.ts",
        `@@@ -1,${inherited.length + 1} -1,1 +1,${inherited.length + 2} @@@`,
        ...inherited,
        "    untouched = 0;",
        "++// merged",
      ].join("\n");
      const context = await buildReviewContextFromDiff(
        { root, target: { kind: "commit", ref: "HEAD" }, diff: parseDiff(raw) },
        config,
        "shallow",
      );
      expect(context.changedFiles[0]?.astSymbols.map((symbol) => symbol.name)).toEqual(["value"]);
    },
  );

  it("prioritizes only new re-exports when a merge rewrites both parents' lists", async () => {
    const root = await createGitRepository();
    const git = (...args: string[]) => execa("git", args, { cwd: root });
    const writeExports = (names: string) =>
      writeFile(
        join(root, "api.ts"),
        `export { alpha, beta, delta, epsilon, ${names} } from "./lib";\n`,
      );
    await writeExports("base");
    await writeFile(
      join(root, "early.ts"),
      'import { alpha, beta, delta, epsilon } from "./api.js";\n',
    );
    for (let i = 0; i < 8; i++) {
      await writeFile(join(root, `barrel${i}.ts`), 'export * from "./api.js";\n');
    }
    await writeFile(
      join(root, "z-caller.ts"),
      'import { price } from "./api.js";\ncharge(price);\n',
    );
    await commitAll(root, "base");
    const { stdout: baseBranch } = await git("branch", "--show-current");
    await git("switch", "-c", "side");
    await writeExports("side");
    await commitAll(root, "side");
    await git("switch", baseBranch);
    await writeExports("main");
    await commitAll(root, "main");
    await expect(git("merge", "side")).rejects.toThrow();
    await writeExports("main, side, price");
    await commitAll(root, "resolve");

    const { stdout: raw } = await git("show", "--format=", "--cc", "--no-ext-diff", "HEAD");
    expect(raw).toContain("diff --cc api.ts");
    const context = await buildReviewContextFromDiff(
      { root, target: { kind: "commit", ref: "HEAD" }, diff: parseDiff(raw) },
      config,
    );
    expect(context.changedFiles[0]?.changedExports).toEqual(["price"]);
    expect(renderReviewContext(context)).toContain("charge(price);");
  });

  it("anchors deletion-only combined hunks to the enclosing declaration", async () => {
    const root = await createGitRepository();
    const git = (...args: string[]) => execa("git", args, { cwd: root });
    const path = join(root, "guard.py");
    const source =
      "def calculate(value):\n    audit(value)\n    return value\n\ndef finish(value):\n    save(value)\n\n    # record completion\n    audit(value)\n";
    await writeFile(path, source);
    await commitAll(root, "base");
    const { stdout: baseBranch } = await git("branch", "--show-current");
    await git("switch", "-c", "side");
    await writeFile(path, source.replaceAll("audit(value)", "verify_side(value)"));
    await commitAll(root, "side");
    await git("switch", baseBranch);
    await writeFile(path, source.replaceAll("audit(value)", "verify_main(value)"));
    await commitAll(root, "main");
    await expect(git("merge", "side")).rejects.toThrow();
    await writeFile(path, source.replaceAll("    audit(value)\n", ""));
    await commitAll(root, "resolve");

    const { stdout: raw } = await git("show", "--format=", "--cc", "--no-ext-diff", "HEAD");
    expect(raw).toContain("diff --cc guard.py");
    expect(raw).toMatch(/^- .*verify_main/m);
    expect(raw).toMatch(/^ -.*verify_side/m);
    expect(raw).not.toMatch(/^\+\+[^+]/m);
    const context = await buildReviewContextFromDiff(
      { root, target: { kind: "commit", ref: "HEAD" }, diff: parseDiff(raw) },
      config,
    );

    expect(context.changedFiles[0]?.changedLines).toEqual([]);
    expect(context.changedFiles[0]?.astSymbols.map((symbol) => symbol.name)).toEqual([
      "calculate",
      "finish",
    ]);
  });

  it("keeps the staged patch and excerpts consistent across same-size edits in one clock tick", async () => {
    const root = await createGitRepository();
    const file = join(root, "src/example.ts");
    await mkdir(join(root, "src"));
    await writeFile(file, "export const value = 1;\n");
    await commitAll(root, "initial");

    // Model a coarse filesystem clock without depending on how quickly Git runs.
    const tick = 1_700_000_000;
    await execa("git", ["config", "core.checkStat", "minimal"], { cwd: root });
    await execa("git", ["config", "core.trustctime", "false"], { cwd: root });
    await writeFile(file, "export const value = 2;\n");
    await utimes(file, tick, tick);
    await execa("git", ["add", "src/example.ts"], { cwd: root });
    await utimes(join(root, ".git/index"), tick, tick);
    await writeFile(file, "export const value = 3;\n");
    await utimes(file, tick, tick);

    process.chdir(root);
    const context = await buildReviewContext({ kind: "staged" }, config, "shallow");
    const rendered = renderReviewContext(context);

    expect(context.diff.raw).toContain("+export const value = 2;");
    expect(rendered).toContain("+export const value = 2;");
    expect(rendered).not.toContain("value = 3");
  });

  it("reads changed-file content from the selected historical commit", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/example.ts"), "export const value = 1;\n", "utf-8");
    await commitAll(root, "first");
    const { stdout: firstCommit } = await execa("git", ["rev-parse", "HEAD"], { cwd: root });

    await writeFile(join(root, "src/example.ts"), "export const value = 2;\n", "utf-8");
    await commitAll(root, "second");

    process.chdir(root);
    const context = await buildReviewContext(
      { kind: "commit", ref: firstCommit.trim() },
      config,
      "shallow",
    );
    const rendered = renderReviewContext(context);

    expect(rendered).toContain("value = 1");
    expect(rendered).not.toContain("value = 2");
  });

  it(
    "reads related files and reference snippets from the staged index",
    { timeout: 15_000 },
    async () => {
      const root = await createGitRepository();
      await mkdir(join(root, "src"));
      await writeFile(
        join(root, "src/example.ts"),
        "export function calculateTotal() {\n  return 1;\n}\n",
        "utf-8",
      );
      await writeFile(
        join(root, "src/example.test.ts"),
        "test('staged related marker', () => calculateTotal());\n",
        "utf-8",
      );
      await writeFile(
        join(root, "src/consumer.ts"),
        [
          "import { calculateTotal } from './example.js';",
          "console.log('staged reference marker', calculateTotal());",
          "",
        ].join("\n"),
        "utf-8",
      );
      await commitAll(root, "initial");

      await writeFile(
        join(root, "src/example.ts"),
        "export function calculateTotal() {\n  return 2;\n}\n",
        "utf-8",
      );
      await execa("git", ["add", "src/example.ts"], { cwd: root });
      await writeFile(
        join(root, "src/example.test.ts"),
        "test('unstaged related marker', () => calculateTotal());\n",
        "utf-8",
      );
      await writeFile(
        join(root, "src/consumer.ts"),
        [
          "import { calculateTotal } from './example.js';",
          "console.log('unstaged reference marker', calculateTotal());",
          "",
        ].join("\n"),
        "utf-8",
      );

      process.chdir(root);
      const context = await buildReviewContext({ kind: "staged" }, config);
      const rendered = renderReviewContext(context);

      expect(context.relatedFiles.map((file) => file.path)).toEqual(["src/example.test.ts"]);
      expect(rendered).toContain("staged related marker");
      expect(rendered).not.toContain("unstaged related marker");
      expect(rendered).toContain("staged reference marker");
      expect(rendered).not.toContain("unstaged reference marker");
    },
  );

  it("collects staged diff, changed file content, related tests, and reference hints", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await mkdir("src");
    await writeFile(".diffowl.yml", "model: provider/model\n", "utf-8");
    await writeFile(
      "src/example.ts",
      ["export function calculateTotal(value: number) {", "  return value + 1;", "}", ""].join(
        "\n",
      ),
      "utf-8",
    );
    await writeFile(
      "src/example.test.ts",
      "import { calculateTotal } from './example.js';\n",
      "utf-8",
    );
    await writeFile(
      "src/consumer.ts",
      "import { calculateTotal } from './example.js';\nconsole.log(calculateTotal(1));\n",
      "utf-8",
    );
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

    await writeFile(
      "src/example.ts",
      ["export function calculateTotal(value: number) {", "  return value + 2;", "}", ""].join(
        "\n",
      ),
      "utf-8",
    );
    await execa("git", ["add", "src/example.ts"]);
    await mkdir(join(root, "packages", "app"), { recursive: true });
    process.chdir(join(root, "packages", "app"));

    const context = await buildReviewContext({ kind: "staged" }, config);
    const rendered = renderReviewContext(context);

    expect(context.diff.files).toHaveLength(1);
    expect(context.changedFiles[0]!.symbols).toContain("calculateTotal");
    expect(context.changedFiles[0]!.changedLines).toContain(2);
    expect(context.changedFiles[0]!.astSymbols[0]!).toMatchObject({
      name: "calculateTotal",
      kind: "function",
      startLine: 1,
      endLine: 3,
    });
    expect(context.changedFiles[0]!.content).toMatchObject({
      status: "loaded",
      render: "ast-symbols",
    });
    expect(rendered).toContain("Mode: staged");
    expect(rendered).toContain("src/example.ts");
    expect(rendered).toContain("Changed AST symbols");
    expect(rendered).toContain("src/example.test.ts");
    expect(rendered).toContain("src/consumer.ts");
    expect(context.changedFiles[0]!.file.path).toBe("src/example.ts");
    expect(rendered).toContain("### Import references");
    expect(rendered).toContain("Terms: example, calculateTotal");
    expect(rendered).toContain("console.log(calculateTotal(1));");
    expect(rendered).toContain("return value + 2");
  });

  it("builds import references from the TypeScript index without git grep", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await mkdir("src");
    await writeFile(
      "src/example.ts",
      ["export function calculateTotal(value: number) {", "  return value + 1;", "}", ""].join(
        "\n",
      ),
      "utf-8",
    );
    await writeFile(
      "src/consumer.ts",
      "import { calculateTotal } from './example.js';\nconsole.log(calculateTotal(1));\n",
      "utf-8",
    );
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

    await writeFile(
      "src/example.ts",
      ["export function calculateTotal(value: number) {", "  return value + 2;", "}", ""].join(
        "\n",
      ),
      "utf-8",
    );
    await execa("git", ["add", "src/example.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    const rendered = renderReviewContext(context);

    expect(rendered).toContain("src/consumer.ts");
    expect(rendered).toContain("### Import references");
    expect(context.diagnostics).toEqual([]);
    expect(rendered).not.toContain("Context diagnostics");
  });

  it("prioritizes changed module exports beyond the AST excerpt limit", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const source = [
      ...Array.from({ length: 25 }, (_, index) => `function helper${index}() { return 1; }`),
      "export const alpha = 1, bravo = 2, charlie = 3, delta = 4;",
      "export function quote() { return 1; }",
      "",
    ].join("\n");
    await writeFile("api.ts", source);
    for (let index = 0; index < 8; index++) {
      await writeFile(`barrel${index}.ts`, 'export * from "./api.js";\n');
    }
    await writeFile("z-caller.ts", 'import { quote } from "./api.js";\ncharge(quote());\n');
    await commitAll(root, "base");
    await writeFile("api.ts", source.replaceAll("return 1;", "return 2;"));
    await execa("git", ["add", "api.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.references.find((ref) => ref.term === "quote")?.matches ?? []).toContainEqual(
      expect.objectContaining({
        path: "z-caller.ts",
        snippet: expect.stringContaining("charge(quote());"),
      }),
    );
  });

  it("does not prioritize an unrelated export for a same-name nested method edit", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const source = [
      "export const alpha = 1, bravo = 2, charlie = 3, delta = 4;",
      "export class Worker { quote() { return 1; } }",
      "export function quote() { return 1; }",
      "",
    ].join("\n");
    await writeFile("api.ts", source);
    for (let index = 0; index < 8; index++) {
      await writeFile(`barrel${index}.ts`, 'export * from "./api.js";\n');
    }
    await writeFile("z-caller.ts", 'import { quote } from "./api.js";\ncharge(quote());\n');
    await commitAll(root, "base");
    await writeFile("api.ts", source.replace("quote() { return 1; }", "quote() { return 2; }"));
    await execa("git", ["add", "api.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.references.find((ref) => ref.term === "quote")).toBeUndefined();
  });

  it("prioritizes stale callers when inserted comments hide the last export", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const source = "export function quote() { return 1; }\n";
    await writeFile("api.ts", source);
    for (let index = 0; index < 8; index++) {
      await writeFile(`barrel${index}.ts`, 'export * from "./api.js";\n');
    }
    await writeFile("z-caller.ts", 'import { quote } from "./api.js";\ncharge(quote());\n');
    await commitAll(root, "base");
    await writeFile("api.ts", `/*\n${source}*/\n`);
    await execa("git", ["add", "api.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.references.find((ref) => ref.term === "quote")?.matches ?? []).toContainEqual(
      expect.objectContaining({
        path: "z-caller.ts",
        snippet: expect.stringContaining("charge(quote());"),
      }),
    );
  });

  it("finds later module and changed export callers before spending terms on barrel exports", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const barrel = 'export { apple, berry, cherry, date } from "./fruit.js";\n';
    const other = 'export { red, blue, green, yellow } from "./colors.js";\n';
    await writeFile("alpha.ts", barrel);
    await writeFile("beta.ts", other);
    await writeFile("orders.ts", "export function order() { return 1; }\n");
    await writeFile("db.ts", "export function connect() { return 1; }\n");
    await writeFile(
      "caller.ts",
      [
        'import * as fruit from "./alpha.js";',
        'import * as colors from "./beta.js";',
        'import "./orders.js";',
        'import { connect } from "./db.js";',
        "",
      ].join("\n"),
    );
    await commitAll(root, "base");
    await writeFile("alpha.ts", barrel.replace("fruit", "a"));
    await writeFile("beta.ts", other.replace("colors", "b"));
    await writeFile("orders.ts", "export function order() { return 2; }\n");
    await writeFile("db.ts", "export function connect() { return 2; }\n");
    for (let i = 0; i < 8; i++) {
      await writeFile(`unused${i}.ts`, "export const unused = 1;\n");
    }
    await execa("git", ["add", "."]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.references.map((ref) => ref.term)).toEqual(
      expect.arrayContaining(["orders", "connect"]),
    );
  });

  it("filters unchanged importers before selecting caller locations and excerpts", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await mkdir("src");
    await writeFile("src/db.ts", "export const connect = 1;\n");
    await writeFile("src/secret.ts", 'import "./db.js";\nprivateSetup();\n');
    await writeFile(
      "outside.ts",
      'import { connect } from "./src/db.js";\noutsideSetup(connect);\n',
    );
    for (const name of ["excluded", "public"]) {
      await writeFile("src/" + name + ".ts", 'import "./db.js";\nsetup();\n');
    }
    await commitAll(root, "base");
    await writeFile("src/db.ts", "export const connect = 2;\n");
    await execa("git", ["add", "src/db.ts"]);

    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    const policy = { ...config, include: ["src/**"], exclude: ["**/secret.ts", "**/excluded.ts"] };
    const context = await buildReviewContextFromDiff(snapshot, policy);
    expect(context.references).toMatchObject([
      {
        term: "db",
        matches: [{ path: "src/public.ts", snippet: expect.stringContaining("setup();") }],
      },
    ]);
    expect(renderReviewContext(context)).not.toMatch(
      /secret\.ts|excluded\.ts|outside\.ts|privateSetup|outsideSetup/,
    );
    const unfiltered = await buildReviewContextFromDiff(snapshot, config);
    expect(renderReviewContext(unfiltered)).toContain("privateSetup()");
    expect(renderReviewContext(unfiltered)).toContain("outsideSetup(connect)");
    const repeated = await buildReviewContextFromDiff(snapshot, policy);
    expect(repeated.references).toEqual(context.references);
  });

  it("lists production callers instead of unchanged tests that import the change", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("price.ts", "export const price = 1;\n");
    for (let index = 0; index < 9; index++) {
      await writeFile(`a${index}.test.ts`, 'import { price } from "./price.js";\nexpect(price);\n');
    }
    await writeFile(
      "total.ts",
      'import { price } from "./price.js";\nexport const total = price;\n',
    );
    await commitAll(root, "base");
    await writeFile("price.ts", "export const price = 2;\n");
    await execa("git", ["add", "price.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.references.find((reference) => reference.term === "price")?.matches).toEqual([
      expect.objectContaining({
        path: "total.ts",
        snippet: expect.stringContaining("total = price"),
      }),
    ]);
  });

  it("resolves callers of an export changed in a test module", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("fixtures.test.ts", "export const fixture = 1;\n");
    await writeFile("total.ts", 'import { fixture } from "./fixtures.test.js";\nuse(fixture);\n');
    await commitAll(root, "base");
    await writeFile("fixtures.test.ts", "export const fixture = 2;\n");
    await execa("git", ["add", "."]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.references).toContainEqual(
      expect.objectContaining({
        term: "fixture",
        matches: [expect.objectContaining({ path: "total.ts" })],
      }),
    );
  });

  it("excerpts source instead of unchanged tests that mention a changed file", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("price.php", "<?php $price = 1;\n");
    for (const name of ["a", "b", "c", "d"]) {
      await writeFile(`${name}.test.php`, "<?php require 'price.php';\n");
    }
    await writeFile("total.php", "<?php require 'price.php';\n");
    await commitAll(root, "base");
    await writeFile("price.php", "<?php $price = 2;\n");
    await execa("git", ["add", "."]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.relatedFiles.map((file) => file.path)).toEqual(["total.php"]);
  });

  it("matches names from changed source before names from changed tests", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("total.vue", "applyDiscount(basePrice)\n");
    await commitAll(root, "base");
    // Git lists price.test.vue first, and it has enough names to fill the limit.
    const names = Array.from({ length: 64 }, (_, index) => `checkCase${index}()`);
    await writeFile("price.test.vue", `${names.join("\n")}\n`);
    await writeFile("price.vue", "applyDiscount(basePrice, 2)\n");
    await execa("git", ["add", "."]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.relatedFiles.map((file) => file.path)).toEqual(["total.vue"]);
  });

  it("spends the shallow diff limit on source before tests", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("price.test.ts", "// case\n".repeat(2_000));
    await writeFile("price.ts", "export const price = 1;\n");
    await execa("git", ["add", "."]);

    const context = await buildReviewContext({ kind: "staged" }, config, "shallow");
    const { text, degradations } = renderReviewContextDocument(context, { depth: "shallow" });
    expect(text).toContain("+export const price = 1;");
    expect(degradations).toContainEqual({ code: "render-diff-truncated", count: 1 });
  });

  it("keeps excluded modules in resolution so their callers are not reassigned", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("db.ts", "export const active = true;\n");
    await writeFile("caller.ts", 'import "./db.js";\n');
    await commitAll(root, "base");
    await writeFile("db.tsx", "export const view = 1;\n");
    await execa("git", ["add", "db.tsx"]);

    const context = await buildReviewContext({ kind: "staged" }, { ...config, exclude: ["db.ts"] });
    expect(context.changedFiles.map(({ file }) => file.path)).toEqual(["db.tsx"]);
    expect(context.references).toEqual([]);
    expect(context.degradations).toEqual([]);
  });

  it("finds the only imported export of a short module after four unused exports", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const source = ["host", "port", "user", "pool", "connect"]
      .map((name) => `export const ${name} = 1;\n`)
      .join("");
    await writeFile("db.ts", source);
    await writeFile("caller.ts", 'import { connect } from "./db.js";\n');
    await writeFile("setup.ts", 'import "./db.js";\n');
    await commitAll(root, "base");
    await writeFile("db.ts", source.replaceAll("= 1", "= 2"));
    await execa("git", ["add", "db.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.references.find((ref) => ref.term === "connect")?.matches).toMatchObject([
      { path: "caller.ts" },
    ]);
    expect(context.references.find((ref) => ref.term === "db")?.matches).toContainEqual(
      expect.objectContaining({ path: "setup.ts" }),
    );
  });

  it("keeps importers of exported functions beyond the display limit for class methods", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const methods = Array.from({ length: 35 }, (_, i) => `  method${i}() { return 1; }`);
    const source = [
      "export class Cache {",
      ...methods,
      "}",
      "export const host = 'localhost';",
      "export const port = 5432;",
      "export const user = 'app';",
      "export function connect() {",
      "  return 1;",
      "}",
      "",
    ].join("\n");
    await writeFile("db.ts", source);
    await writeFile("caller.ts", 'import { connect } from "./db.js";\nconnect();\n');
    await commitAll(root, "base");
    await writeFile("db.ts", source.replaceAll("return 1", "return 2"));
    await execa("git", ["add", "db.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.references.find((ref) => ref.term === "connect")?.matches).toContainEqual(
      expect.objectContaining({ path: "caller.ts" }),
    );
  });

  it("does not match User when an importer only names Username", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/a.ts"),
      "export interface User { id: string }\nexport type Username = string;\n",
      "utf-8",
    );
    await writeFile(
      join(root, "src/b.ts"),
      "import type { Username } from './a.js';\nexport type Login = Username;\n",
      "utf-8",
    );
    await commitAll(root, "initial");
    await writeFile(
      join(root, "src/a.ts"),
      "export interface User { id: number }\nexport type Username = string;\n",
      "utf-8",
    );
    await execa("git", ["add", "src/a.ts"], { cwd: root });

    process.chdir(root);
    const context = await buildReviewContext({ kind: "staged" }, config);

    expect(context.references.find((reference) => reference.term === "User")).toBeUndefined();
    expect(
      context.references.find((reference) => reference.term === "Username")?.matches,
    ).toContainEqual(expect.objectContaining({ path: "src/b.ts" }));
  });

  it("resolves ESM .js specifiers to changed .tsx modules", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/button.tsx"),
      "export function Button() { return null; }\n",
      "utf-8",
    );
    await writeFile(
      join(root, "src/consumer.ts"),
      "import { Button } from './button.js';\nconsole.log(Button());\n",
      "utf-8",
    );
    await commitAll(root, "initial");
    await writeFile(
      join(root, "src/button.tsx"),
      "export function Button() { return 'ok'; }\n",
      "utf-8",
    );
    await execa("git", ["add", "src/button.tsx"], { cwd: root });

    process.chdir(root);
    const context = await buildReviewContext({ kind: "staged" }, config);

    expect(
      context.references.find((reference) => reference.term === "Button")?.matches,
    ).toContainEqual(expect.objectContaining({ path: "src/consumer.ts" }));
  });

  it("does not attach side-effect importers to symbol terms", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/example.ts"),
      "export function calculateTotal() { return 1; }\n",
      "utf-8",
    );
    await writeFile(join(root, "src/side-effect.ts"), "import './example.js';\n", "utf-8");
    await writeFile(
      join(root, "src/named.ts"),
      "import { calculateTotal } from './example.js';\nconsole.log(calculateTotal());\n",
      "utf-8",
    );
    await commitAll(root, "initial");
    await writeFile(
      join(root, "src/example.ts"),
      "export function calculateTotal() { return 2; }\n",
      "utf-8",
    );
    await execa("git", ["add", "src/example.ts"], { cwd: root });

    process.chdir(root);
    const context = await buildReviewContext({ kind: "staged" }, config);

    expect(
      context.references.find((reference) => reference.term === "calculateTotal")?.matches,
    ).toEqual([expect.objectContaining({ path: "src/named.ts" })]);
    expect(context.references.find((reference) => reference.term === "example")?.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "src/side-effect.ts" }),
        expect.objectContaining({ path: "src/named.ts" }),
      ]),
    );
  });

  it("includes default-import sites for a named default export", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/example.ts"),
      "export default function createTotal() { return 1; }\n",
      "utf-8",
    );
    await writeFile(
      join(root, "src/consumer.ts"),
      "import createTotal from './example.js';\nconsole.log(createTotal());\n",
      "utf-8",
    );
    await commitAll(root, "initial");
    await writeFile(
      join(root, "src/example.ts"),
      "export default function createTotal() { return 2; }\n",
      "utf-8",
    );
    await execa("git", ["add", "src/example.ts"], { cwd: root });

    process.chdir(root);
    const context = await buildReviewContext({ kind: "staged" }, config);

    expect(
      context.references.find((reference) => reference.term === "createTotal")?.matches,
    ).toContainEqual(expect.objectContaining({ path: "src/consumer.ts" }));
  });

  it.each([
    { declaration: "export { calculate as quote };", term: "quote", clause: "{ quote }" },
    {
      declaration: "export { calculate as quote, limit };",
      definition: "const limit = 4,\n  calculate = () => { return 1; };",
      term: "quote",
      clause: "{ quote }",
    },
    { declaration: "export { calculate as default };", term: "default", clause: "quote" },
    { declaration: "export default calculate;", term: "calculate", clause: "quote" },
  ])(
    "prioritizes direct callers for $declaration under excerpt pressure",
    async ({ declaration, definition, term, clause }) => {
      const root = await createGitRepository();
      process.chdir(root);
      const source = [
        "export const alpha = 1;",
        "export const bravo = 1;",
        "export const charlie = 1;",
        "export const delta = 1;",
        definition ?? "function calculate() { return 1; }",
        declaration,
        "",
      ].join("\n");
      await writeFile("quote.ts", source);
      for (let index = 0; index < 8; index++) {
        await writeFile(`barrel${index}.ts`, 'export * from "./quote.js";\n');
      }
      await writeFile("z-caller.ts", `import ${clause} from "./quote.js";\ncharge(quote());\n`);
      await commitAll(root, "base");
      await writeFile("quote.ts", source.replace("return 1", "return 2"));
      await execa("git", ["add", "quote.ts"]);

      const context = await buildReviewContext({ kind: "staged" }, config);
      const quote = context.references.find((reference) => reference.term === term);
      expect(quote?.matches).toContainEqual(
        expect.objectContaining({
          path: "z-caller.ts",
          snippet: expect.stringContaining("charge(quote());"),
        }),
      );
      expect(renderReviewContext(context)).toContain("charge(quote());");
    },
  );

  it.each([
    ["source", 'export { price } from "./fees.js";', 'export { price } from "./costs.js";'],
    ["removed declaration", "export function price() { return 1; }", ""],
    ["removed modifier", "export function price() { return 1; }", "function price() { return 1; }"],
    [
      "require alias",
      'import price = require("./fees.cjs");\nexport { price };',
      'import price = require("./costs.cjs");\nexport { price };',
    ],
    [
      "removed public name",
      'export { price } from "./fees.js";',
      'export { price as cost } from "./fees.js";',
    ],
    [
      "changed import",
      'export { local as price };\nimport { price as local } from "./fees.js";',
      'export { local as price };\nimport { price as local } from "./costs.js";',
    ],
    [
      "live default",
      "let price = 1;\nexport default price;\nprice++;",
      "let price = 1;\nexport { price as default };\nprice++;",
    ],
    [
      "deleted alias",
      'export { alpha, bravo, charlie, delta,\n  oldName as\n  price\n} from "./fees.js";',
      'export { alpha, bravo, charlie, delta,\n  price\n} from "./fees.js";',
    ],
    [
      "alias on the source line",
      'export { alpha, bravo, charlie, delta,\n oldName as price } from "./fees.js";',
      'export { alpha, bravo, charlie, delta,\n cost as price } from "./fees.js";',
    ],
  ])(
    "prioritizes a changed re-export over earlier exports in a barrel (%s)",
    async (kind, before, after) => {
      const root = await createGitRepository();
      process.chdir(root);
      const prefix = before.includes("alpha")
        ? ""
        : "export const alpha = 1, bravo = 2, charlie = 3, delta = 4;\n";
      const path = kind === "require alias" ? "api.cts" : "api.ts";
      const module = path === "api.cts" ? "./api.cjs" : "./api.js";
      await writeFile(path, prefix + before + "\n");
      await writeFile(
        "fees.ts",
        "export const price = 1, oldName = 2, cost = 3, alpha = 1, bravo = 2, charlie = 3, delta = 4;\n",
      );
      await writeFile("costs.ts", "export const price = 2;\n");
      await writeFile("early.ts", `import { alpha, bravo, charlie, delta } from "${module}";\n`);
      for (let i = 0; i < 8; i++) {
        await writeFile(`barrel${i}.ts`, `export * from "${module}";\n`);
      }
      const clause = kind === "live default" ? "price" : "{ price }";
      await writeFile("z-caller.ts", `import ${clause} from "${module}";\ncharge(price);\n`);
      await commitAll(root, "base");
      await writeFile(path, prefix + after + "\n");
      await execa("git", ["add", path]);
      const context = await buildReviewContext({ kind: "staged" }, config);
      expect(renderReviewContext(context)).toContain("charge(price);");
    },
  );

  it("retains namespace users when a default export becomes anonymous", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const source = "const handler = () => 1;\nexport default handler;\n";
    await writeFile("api.ts", source);
    await writeFile("caller.ts", 'import * as api from "./api.js";\napi.default();\n');
    await commitAll(root, "base");
    await writeFile("api.ts", source.replace("default handler", "default () => handler()"));
    await execa("git", ["add", "api.ts"]);
    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.references.find((ref) => ref.term === "default")?.matches).toContainEqual(
      expect.objectContaining({
        path: "caller.ts",
        snippet: expect.stringContaining("api.default();"),
      }),
    );
  });

  it("prioritizes a changed named export even when the default has the same display name", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const source = [
      "function price() { return 0; }",
      "export default price;",
      "function quote() { return 1; }",
      "export { quote as price };",
      "",
    ].join("\n");
    await writeFile("api.ts", source);
    for (let i = 0; i < 8; i++) {
      await writeFile(`default${i}.ts`, 'import price from "./api.js";\n');
    }
    await writeFile("z-caller.ts", 'import { price } from "./api.js";\ncharge(price());\n');
    await writeFile("z-barrel.ts", 'export * from "./api.js";\n// public prices\n');
    await commitAll(root, "base");
    await writeFile("api.ts", source.replace("return 1", "return 2"));
    await execa("git", ["add", "api.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(renderReviewContext(context)).toContain("charge(price());");
    expect(renderReviewContext(context)).toContain("// public prices");
  });

  it("separates aliased default imports from named exports and star re-exports", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const source = "export default function Widget() { return 1; }\nexport const View = 1;\n";
    await writeFile("widget.ts", source);
    await writeFile("alias.ts", 'import View from "./widget.js";\n');
    await writeFile("named.ts", 'import { default as View } from "./widget.js";\n');
    await writeFile("barrel.ts", 'export * from "./widget.js";\n');
    await commitAll(root, "base");
    await writeFile("widget.ts", source.replaceAll("1", "2"));
    await execa("git", ["add", "widget.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    const callers = (term: string) =>
      context.references
        .find((ref) => ref.term === term)
        ?.matches.map((match) => match.path)
        .sort();
    expect(callers("Widget")).toEqual(["alias.ts", "named.ts"]);
    expect(callers("View")).toEqual(["barrel.ts"]);
  });

  it.each(["price", "prices"])(
    "prioritizes direct callers of price in %s.ts across all import sites",
    async (module) => {
      const root = await createGitRepository();
      process.chdir(root);
      const path = module + ".ts";
      await writeFile(path, "export const price = 1;\nexport const other = 2;\n");
      for (let i = 0; i < 8; i++) {
        await writeFile(`barrel${i}.ts`, `export * from "./${module}.js";\n`);
        await writeFile(`another${i}.ts`, `import { other } from "./${module}.js";\n`);
      }
      await writeFile("caller.ts", `import { price } from "./${module}.js";\ncharge(price);\n`);
      await commitAll(root, "base");
      await writeFile(path, "export const price = 2;\nexport const other = 2;\n");
      await execa("git", ["add", path]);

      const context = await buildReviewContext({ kind: "staged" }, config);
      const rendered = renderReviewContext(context);
      expect(rendered).toContain("charge(price);");
      expect(rendered).toContain("barrel7.ts:1:");
    },
  );

  it("keeps later changed files when an earlier module has hundreds of importers", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src/importers"), { recursive: true });
    await writeFile(
      join(root, "src/popular.ts"),
      "export function popularFn() { return 1; }\n",
      "utf-8",
    );
    await writeFile(join(root, "src/rare.ts"), "export function rareFn() { return 1; }\n", "utf-8");
    await writeFile(
      join(root, "src/rare-consumer.ts"),
      "import { rareFn } from './rare.js';\nconsole.log(rareFn());\n",
      "utf-8",
    );
    await Promise.all(
      Array.from({ length: 201 }, (_, index) =>
        writeFile(
          join(root, `src/importers/c${String(index).padStart(3, "0")}.ts`),
          "import { popularFn } from '../popular.js';\nexport const n = popularFn;\n",
          "utf-8",
        ),
      ),
    );
    await commitAll(root, "initial");
    await writeFile(
      join(root, "src/popular.ts"),
      "export function popularFn() { return 2; }\n",
      "utf-8",
    );
    await writeFile(join(root, "src/rare.ts"), "export function rareFn() { return 2; }\n", "utf-8");
    await execa("git", ["add", "src/popular.ts", "src/rare.ts"], { cwd: root });

    process.chdir(root);
    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    const reads = vi.spyOn(snapshot.source, "read");
    const context = await buildReviewContextFromDiff(snapshot, config);

    expect(
      context.references.find((reference) => reference.term === "rare")?.matches,
    ).toContainEqual(expect.objectContaining({ path: "src/rare-consumer.ts" }));
    const popular = context.references.find((reference) => reference.term === "popular");
    expect(popular?.matches).toHaveLength(201);
    expect(popular?.matches.filter((match) => match.snippet)).toHaveLength(8);
    expect(context.degradations).not.toContainEqual(
      expect.objectContaining({ code: "impact-index-results-truncated" }),
    );
    expect(renderReviewContext(context)).toContain("src/importers/c200.ts:1:");
    const importerReads = reads.mock.calls.filter(([path]) => path.startsWith("src/importers/"));
    expect(importerReads).toHaveLength(8);
    reads.mockRestore();
  }, 20_000);

  it("retains every indexed binding beyond the excerpt budget at deduplicated locations", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src"));
    const before =
      "export function popularFn() { return 1; }\nexport const extraUnqueried = 1;\nexport default 1;\n";
    await writeFile(join(root, "src/popular.ts"), before);
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        writeFile(
          join(root, `src/c${String(index).padStart(2, "0")}.ts`),
          "import localOnly, { popularFn, extraUnqueried } from './popular.js'; import * as allExports from './popular.js';\nimport './popular.js';\nexport * from './popular.js';\n",
        ),
      ),
    );
    await commitAll(root, "initial");
    await writeFile(join(root, "src/popular.ts"), before.replace("return 1", "return 2"));
    await execa("git", ["add", "src/popular.ts"], { cwd: root });
    process.chdir(root);

    const context = await buildReviewContext({ kind: "staged" }, config);
    const rendered = renderReviewContext(context);
    const excerptLocations = new Set(
      context.references
        .find((reference) => reference.term === "popular")
        ?.matches.filter((match) => match.snippet)
        .map((match) => `${match.path}:${match.line}`),
    );
    expect(excerptLocations.size).toBe(8);
    const lastLocation = rendered.split("\n").find((line) => line.startsWith("- src/c09.ts:1:"));
    expect(lastLocation).toContain("localOnly");
    expect(lastLocation).toContain("popularFn");
    expect(lastLocation).toContain("extraUnqueried");
    expect(lastLocation).toContain("allExports");
    expect(lastLocation).toContain("Terms: popular, popularFn");
    expect(rendered.match(/^- src\/c\d+\.ts:\d+:/gm)).toHaveLength(30);
    expect(rendered).toContain('src/c09.ts:2: side-effect import "./popular.js"');
    expect(rendered).toContain('src/c09.ts:3: re-export * from "./popular.js"');
    expect(
      context.references
        .flatMap((reference) => reference.matches)
        .filter((match) => match.path === "src/c09.ts")
        .every((match) => !match.snippet),
    ).toBe(true);
  });

  it("keeps import references when one module fails to parse", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/example.ts"),
      "export function calculateTotal() { return 1; }\n",
      "utf-8",
    );
    await writeFile(
      join(root, "src/consumer.ts"),
      "import { calculateTotal } from './example.js';\nconsole.log(calculateTotal());\n",
      "utf-8",
    );
    await writeFile(join(root, "src/broken.ts"), "export const broken = true;\n", "utf-8");
    await commitAll(root, "initial");
    await writeFile(
      join(root, "src/example.ts"),
      "export function calculateTotal() { return 2; }\n",
      "utf-8",
    );
    await execa("git", ["add", "src/example.ts"], { cwd: root });

    const originalParse = moduleBindings.parseModuleBindings;
    const spy = vi.spyOn(moduleBindings, "parseModuleBindings").mockImplementation((input) => {
      if (input.path === "src/broken.ts") {
        throw new Error("unexpected parser failure");
      }
      return originalParse(input);
    });

    try {
      process.chdir(root);
      const context = await buildReviewContext({ kind: "staged" }, config);

      expect(context.diagnostics).toEqual(
        expect.arrayContaining([
          expect.stringContaining("src/broken.ts"),
          expect.stringContaining("unexpected parser failure"),
        ]),
      );
      expect(context.diagnostics.join("\n")).not.toContain("TypeScript import index failed");
      expect(context.degradations).toContainEqual({
        code: "impact-index-module-skipped",
        count: 1,
      });
      expect(
        context.references.find((reference) => reference.term === "calculateTotal")?.matches,
      ).toContainEqual(expect.objectContaining({ path: "src/consumer.ts" }));
    } finally {
      spy.mockRestore();
    }
  });

  it("retains staged and committed import references in a SHA-256 repository", async () => {
    const root = await createGitRepository("--object-format=sha256");
    await writeFile(join(root, "billing.ts"), "export const total = 1;\n");
    await writeFile(
      join(root, "consumer.ts"),
      "import { total } from './billing.js';\nconsole.log(total);\n",
    );
    await commitAll(root, "initial");
    await writeFile(join(root, "billing.ts"), "export const total = 2;\n");
    await execa("git", ["add", "billing.ts"], { cwd: root });
    process.chdir(root);
    for (const kind of ["staged", "last-commit"] as const) {
      if (kind === "last-commit") await execa("git", ["commit", "-m", "changed"], { cwd: root });
      const context = await buildReviewContext({ kind }, config);
      expect(context.references.flatMap((reference) => reference.matches)).toContainEqual(
        expect.objectContaining({ path: "consumer.ts" }),
      );
    }
  });

  it("keeps the pinned index outside the worktree and preserves the original staged content", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src", "scratch"), { recursive: true });
    await writeFile(join(root, "value.ts"), "export const value = 2;\n");
    await execa("git", ["add", "value.ts"], { cwd: root });
    process.chdir(join(root, "src"));
    try {
      vi.stubEnv("TMPDIR", "scratch");
      vi.stubEnv("TEMP", "scratch");
      vi.stubEnv("TMP", "scratch");
      const index = await openStagedIndex(root);
      try {
        const snapshot = await loadReviewSnapshot(
          root,
          { kind: "staged" },
          { indexFile: index.path },
        );
        await writeFile(join(root, "value.ts"), "export const value = 3;\n");
        await execa("git", ["add", "."], { cwd: root });
        expect((await execa("git", ["ls-files"], { cwd: root })).stdout).toBe("value.ts");
        expect(snapshot.diff.files.map((file) => file.path)).toEqual(["value.ts"]);
        expect(await snapshot.source.read("value.ts", 100)).toEqual({
          status: "loaded",
          content: "export const value = 2;\n",
        });
      } finally {
        await index.dispose();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses the pinned index for related source and caller excerpts after restaging", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("kernel.cpp", '#include "kernel.h"\nint earlier();\n');
    await writeFile("caller.ts", 'import "./db.js";\nearlier();\n');
    await commitAll(root, "base");
    await writeFile("kernel.h", "int version();\n");
    await writeFile("db.ts", "export const version = 2;\n");
    await execa("git", ["add", "."]);
    const index = await openStagedIndex(root);
    try {
      const snapshot = await loadReviewSnapshot(
        root,
        { kind: "staged" },
        { indexFile: index.path },
      );
      await writeFile("kernel.cpp", '#include "kernel.h"\nint later();\n');
      await writeFile("caller.ts", "later();\n");
      await execa("git", ["add", "."]);
      const context = await buildReviewContextFromDiff(snapshot, config);
      expect(context.relatedFiles).toContainEqual(
        expect.objectContaining({
          path: "kernel.cpp",
          content: expect.stringContaining("int earlier();"),
        }),
      );
      expect(context.references).toMatchObject([
        {
          term: "db",
          matches: [{ path: "caller.ts", snippet: expect.stringContaining("earlier();") }],
        },
      ]);
      expect(renderReviewContext(context)).not.toContain("later()");
    } finally {
      await index.dispose();
    }
  });

  it("keeps a private index out of a linked worktree nested under .git", async () => {
    const main = await createGitRepository();
    await execa("git", ["commit", "--allow-empty", "-m", "base"], { cwd: main });
    const linked = join(main, ".git", "checkouts", "topic");
    await execa("git", ["worktree", "add", "--detach", linked], { cwd: main });
    const root = await createGitRepository("--separate-git-dir", join(linked, "metadata"));
    await writeFile(join(root, "value.ts"), "export const value = 1;\n");
    await execa("git", ["add", "value.ts"], { cwd: root });

    const stageAll = async () => {
      await execa("git", ["add", "-A"], { cwd: linked });
      return (await execa("git", ["ls-files", "-z"], { cwd: linked })).stdout;
    };
    const before = await stageAll();
    const index = await openStagedIndex(root);
    try {
      expect(await stageAll()).toBe(before);
    } finally {
      await index.dispose();
    }
  });

  it("keeps stale importers connected across a rename", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/old-module.ts"),
      "export function calculateTotal() { return 1; }\n",
      "utf-8",
    );
    await writeFile(
      join(root, "src/consumer.ts"),
      "import { calculateTotal } from './old-module.js';\nconsole.log(calculateTotal());\n",
      "utf-8",
    );
    await commitAll(root, "initial");
    await execa("git", ["mv", "src/old-module.ts", "src/new-module.ts"], { cwd: root });

    process.chdir(root);
    const context = await buildReviewContext({ kind: "staged" }, config);

    expect(context.diff.files).toContainEqual(
      expect.objectContaining({
        path: "src/new-module.ts",
        oldPath: "src/old-module.ts",
        status: "renamed",
      }),
    );
    expect(
      context.references.find((reference) => reference.term === "new-module")?.matches,
    ).toContainEqual(expect.objectContaining({ path: "src/consumer.ts" }));
  });

  it("rebuilds a corrupt blob cache entry on the next review", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/example.ts"),
      "export function calculateTotal() { return 1; }\n",
      "utf-8",
    );
    await writeFile(
      join(root, "src/consumer.ts"),
      "import { calculateTotal } from './example.js';\nconsole.log(calculateTotal());\n",
      "utf-8",
    );
    await commitAll(root, "initial");
    await writeFile(
      join(root, "src/example.ts"),
      "export function calculateTotal() { return 2; }\n",
      "utf-8",
    );
    await execa("git", ["add", "src/example.ts"], { cwd: root });
    process.chdir(root);

    const first = await buildReviewContext({ kind: "staged" }, config);
    expect(first.references.some((reference) => reference.term === "calculateTotal")).toBe(true);
    const { stdout } = await execa("git", ["ls-files", "-s", "--cached", "--", "src/consumer.ts"], {
      cwd: root,
    });
    const oid = stdout.match(/^\d+ ([0-9a-f]{40}) 0\t/)?.[1];
    expect(oid).toBeDefined();
    await writeFile(join(root, ".diffowl", "impact", "blobs", `${oid}.json`), "{", "utf-8");

    const second = await buildReviewContext({ kind: "staged" }, config);

    expect(
      second.references.find((reference) => reference.term === "calculateTotal")?.matches,
    ).toContainEqual(expect.objectContaining({ path: "src/consumer.ts" }));
  });

  it("rebuilds a blob cache entry produced by a different TypeScript parser", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "src/example.ts"),
      "export function calculateTotal() { return 1; }\n",
      "utf-8",
    );
    await writeFile(
      join(root, "src/consumer.ts"),
      "import { calculateTotal } from './example.js';\nconsole.log(calculateTotal());\n",
      "utf-8",
    );
    await commitAll(root, "initial");
    await writeFile(
      join(root, "src/example.ts"),
      "export function calculateTotal() { return 2; }\n",
      "utf-8",
    );
    await execa("git", ["add", "src/example.ts"], { cwd: root });
    process.chdir(root);

    const first = await buildReviewContext({ kind: "staged" }, config);
    expect(first.references.some((reference) => reference.term === "calculateTotal")).toBe(true);
    const { stdout } = await execa("git", ["ls-files", "-s", "--cached", "--", "src/consumer.ts"], {
      cwd: root,
    });
    const oid = stdout.match(/^\d+ ([0-9a-f]{40}) 0\t/)?.[1];
    if (!oid) throw new Error("expected cached consumer blob oid");
    const blobPath = join(root, ".diffowl", "impact", "blobs", `${oid}.json`);
    await writeFile(
      blobPath,
      `${JSON.stringify({
        version: 4,
        parserVersion: "0.0.0-mismatch",
        oid,
        exports: [],
        imports: [],
      })}\n`,
      "utf-8",
    );

    const second = await buildReviewContext({ kind: "staged" }, config);

    expect(
      second.references.find((reference) => reference.term === "calculateTotal")?.matches,
    ).toContainEqual(expect.objectContaining({ path: "src/consumer.ts" }));
  });

  it("skips snippets for large reference files while keeping line hints", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await mkdir("src");
    await writeFile(
      "src/example.ts",
      ["export function calculateTotal(value: number) {", "  return value + 1;", "}", ""].join(
        "\n",
      ),
      "utf-8",
    );
    await writeFile(
      "src/large-consumer.ts",
      [
        "import { calculateTotal } from './example.js';",
        "// before large reference",
        "x".repeat(270_000),
        "console.log(calculateTotal(1));",
        "// after large reference",
      ].join("\n"),
      "utf-8",
    );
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

    await writeFile(
      "src/example.ts",
      ["export function calculateTotal(value: number) {", "  return value + 2;", "}", ""].join(
        "\n",
      ),
      "utf-8",
    );
    await execa("git", ["add", "src/example.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    const rendered = renderReviewContext(context);

    expect(rendered).toContain(
      'src/large-consumer.ts:1: named imports { calculateTotal } from "./example.js"',
    );
    expect(rendered).not.toContain("// before large reference");
    expect(rendered).not.toContain("// after large reference");
  });

  it("keeps import matches when the symbol appears after rendered text truncation", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await mkdir("src");
    await writeFile(
      "src/example.ts",
      ["export function calculateTotal(value: number) {", "  return value + 1;", "}", ""].join(
        "\n",
      ),
      "utf-8",
    );
    await writeFile(
      "src/long-line-consumer.ts",
      `/*${"x".repeat(260)}*/ import { calculateTotal } from './example.js';\n`,
      "utf-8",
    );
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

    await writeFile(
      "src/example.ts",
      ["export function calculateTotal(value: number) {", "  return value + 2;", "}", ""].join(
        "\n",
      ),
      "utf-8",
    );
    await execa("git", ["add", "src/example.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    const rendered = renderReviewContext(context);

    expect(rendered).toContain("src/long-line-consumer.ts:1:");
  });

  it("skips lockfiles when building prompt context", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await writeFile("package.json", '{"name":"fixture"}\n', "utf-8");
    await writeFile("pnpm-lock.yaml", "lockfileVersion: '9.0'\n", "utf-8");
    const nestedLockfiles = [
      "packages/a/package-lock.json",
      "packages/b/pnpm-lock.yaml",
      "packages/c/yarn.lock",
      "packages/d/bun.lockb",
    ];
    for (const path of nestedLockfiles) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `initial ${path}\n`, "utf-8");
    }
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

    await writeFile("package.json", '{"name":"fixture","version":"1.0.0"}\n', "utf-8");
    await writeFile(
      "pnpm-lock.yaml",
      ["lockfileVersion: '9.0'", "packages:", "  /large:", "    resolution: {}"].join("\n"),
      "utf-8",
    );
    for (const path of nestedLockfiles) {
      await writeFile(path, `nested lock marker ${path}\n`, "utf-8");
    }
    await execa("git", ["add", "."]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    const rendered = renderReviewContext(context);

    expect(context.changedFiles.map((file) => file.file.path)).toContain("package.json");
    expect(context.changedFiles.map((file) => file.file.path)).not.toContain("pnpm-lock.yaml");
    expect(context.skippedFiles.map((file) => file.path)).toContain("pnpm-lock.yaml");
    expect(context.skippedFiles.map((file) => file.path)).toEqual(
      expect.arrayContaining(nestedLockfiles),
    );
    expect(context.changedFiles.map((file) => file.file.path)).toEqual(
      expect.not.arrayContaining(nestedLockfiles),
    );
    expect(rendered).toContain("Skipped by include/exclude rules");
    expect(rendered).not.toContain("packages:");
    expect(rendered).not.toContain("nested lock marker");
  });

  it("skips oversized changed file content before rendering context", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await mkdir("src");
    await writeFile("src/large.txt", "x".repeat(530_000), "utf-8");

    const context = await buildReviewContextFromDiff(
      {
        root: process.cwd(),
        target: { kind: "staged" },
        diff: {
          raw: [
            "diff --git a/src/large.txt b/src/large.txt",
            "--- a/src/large.txt",
            "+++ b/src/large.txt",
            "@@ -1,1 +1,1 @@",
            "-old",
            "+new",
          ].join("\n"),
          summary: "~ src/large.txt (+1/-1)",
          files: [{ path: "src/large.txt", status: "modified", additions: 1, deletions: 1 }],
          diagnostics: ["diff truncated"],
        },
      },
      config,
      "shallow",
    );
    const rendered = renderReviewContext(context);

    expect(context.diagnostics).toEqual(["diff truncated"]);
    expect(context.degradations).toEqual(
      expect.arrayContaining([
        { code: "diff-output-truncated", count: 1 },
        { code: "changed-file-unavailable", count: 1 },
      ]),
    );
    expect(context.changedFiles[0]!.content).toEqual({
      status: "skipped",
      reason: expect.stringContaining("file too large for context"),
      uncovered: true,
    });
    expect(rendered).toContain("Context diagnostics");
    expect(rendered).toContain("diff truncated");
    expect(rendered).toContain("File content skipped: file too large for context");
  });

  it("counts shortened or missing outline entries and omitted changed declarations", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const imports = Array.from({ length: 30 }, (_, i) => "import lib" + i);
    const functions = Array.from({ length: 31 }, (_, i) => "def fn" + i + "(): pass");
    await writeFile(
      "app.py",
      ["import " + "a".repeat(510), ...imports, ...functions, ""].join("\n"),
    );
    await execa("git", ["add", "."]);
    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.degradations).toEqual(
      expect.arrayContaining([
        { code: "file-outline-truncated", count: 3 },
        { code: "ast-symbol-omitted", count: 11 },
      ]),
    );
  });

  it("counts truncated nearby lines only when the review depth includes them", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const prefix = "unchanged\n".repeat(200) + "x".repeat(13_000) + "\n";
    await writeFile("deploy.custom", prefix + "old\n");
    await commitAll(root, "base");
    await writeFile("deploy.custom", prefix + "new\n");
    await execa("git", ["add", "."]);

    const staged = { kind: "staged" } as const;
    const full = await buildReviewContext(staged, config);
    expect(full.degradations).toContainEqual({ code: "changed-file-truncated", count: 1 });
    const shallow = await buildReviewContext(staged, config, "shallow");
    expect(shallow.degradations).toEqual([]);
    expect(shallow.changedFiles[0]?.content).toMatchObject({ render: "diff-only" });
  });

  it("shows nearby lines for a small change beyond the file prefix in any language", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const lines = Array.from({ length: 800 }, (_, i) => "Unchanged directive " + (i + 1));
    await writeFile("deploy.custom", lines.join("\n"));
    await commitAll(root, "base");
    lines[700] = "first change";
    lines[705] = "second change";
    lines[750] = "third change";
    await writeFile("deploy.custom", lines.join("\n"));
    await execa("git", ["add", "."]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    const rendered = renderReviewContext(context);
    expect(rendered).toContain("+first change");
    expect(rendered).toContain("694: Unchanged directive 694");
    expect(rendered.match(/709: Unchanged directive 709/g)).toHaveLength(1);
    expect(rendered).toContain("760: Unchanged directive 760");
    expect(rendered).not.toContain("Unchanged directive 101");
    expect(renderReviewContext(context, { depth: "shallow" })).not.toContain(
      "Unchanged directive 694",
    );
    expect(context.degradations).not.toContainEqual({ code: "changed-file-truncated", count: 1 });
  });

  it("anchors deletion-only edits without reporting unchanged post-image lines as additions", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const body = "    # before the check\n".repeat(120);
    await writeFile(
      "guard.py",
      "def validate(value):\n" + body + "    assert value\n    return value\n",
    );
    const settings = Array.from({ length: 180 }, (_, i) => "Setting " + (i + 1)).join("\n") + "\n";
    await writeFile("rules.conf", settings + "deny all\n");
    await commitAll(root, "base");
    await writeFile("guard.py", "def validate(value):\n" + body + "    return value\n");
    await writeFile("rules.conf", settings);
    await execa("git", ["add", "."]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.changedFiles.flatMap((file) => file.changedLines)).toEqual([]);
    const rendered = renderReviewContext(context);
    expect(rendered).toContain("function validate (1-122)");
    expect(rendered).toContain("173: Setting 173");
    expect(rendered).not.toContain("181: ");
    expect(rendered).not.toContain("Changed lines:");
  });

  it.each([
    ["api.ts", "export", "function calculate() { return 1; }", ""],
    ["api.py", "@cached", "def calculate(): return 1", ""],
    ["api.py", "@cached", "def calculate(): return 1", "# caching disabled\n"],
  ])(
    "keeps the declaration when removing its prefix in %s",
    async (path, prefix, body, replacement) => {
      const root = await createGitRepository();
      process.chdir(root);
      await writeFile(path, `\n${prefix}\n${body}\n`);
      await commitAll(root, "base");
      await writeFile(path, `\n${replacement}${body}\n`);
      await execa("git", ["add", path]);
      const context = await buildReviewContext({ kind: "staged" }, config);
      expect(context.changedFiles[0]?.astSymbols).toMatchObject([
        { name: "calculate", startLine: replacement ? 3 : 2 },
      ]);
    },
  );

  it.each([
    [0, ""],
    [3, ""],
    [3, "\n"],
  ] as const)(
    "retains the owner of a deleted final return with diff.context=%i and gap %j",
    async (radius, gap) => {
      const root = await createGitRepository();
      process.chdir(root);
      await execa("git", ["config", "diff.context", String(radius)]);
      const first = "def calculate():\n    prepare()\n" + gap;
      const next = "def unchanged():\n    return 1\n";
      await writeFile("api.py", first + "    return 2\n" + next);
      await writeFile("caller.py", "calculate()\n");
      await commitAll(root, "base");
      await writeFile("api.py", first + next);
      await execa("git", ["add", "api.py"]);
      const context = await buildReviewContext({ kind: "staged" }, config);
      if (!radius) expect(context.diff.raw).toContain("+2,0 @@");
      expect(context.changedFiles[0]?.astSymbols.map((s) => s.name)).toEqual(["calculate"]);
      expect(context.relatedFiles.map((file) => file.path)).toEqual(["caller.py"]);
    },
  );

  it.each([0, 3])(
    "keeps neighboring declarations unchanged for a whole deletion with diff.context=%i",
    async (radius) => {
      const root = await createGitRepository();
      process.chdir(root);
      await execa("git", ["config", "diff.context", String(radius)]);
      const previous = "def previous():\n    return 3\n";
      const survivor = "def untouched():\n    return 1\n" + "# padding\n".repeat(110);
      await writeFile("api.py", previous + "def removed():\n    return 0\n" + survivor);
      await writeFile("caller.py", "untouched()\n");
      await commitAll(root, "base");
      await writeFile("api.py", previous + survivor);
      await execa("git", ["add", "api.py"]);
      const context = await buildReviewContext({ kind: "staged" }, config);
      expect(context.changedFiles[0]?.astSymbols).toEqual([]);
      expect(context.relatedFiles).toEqual([]);
      expect(renderReviewContext(context)).toContain("3: def untouched():");
    },
  );

  it("keeps empty changed files as successfully loaded content", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await mkdir("src");
    await writeFile("src/empty.ts", "", "utf-8");

    const context = await buildReviewContextFromDiff(
      {
        root: process.cwd(),
        target: { kind: "commit", ref: "HEAD" },
        diff: {
          raw: [
            "diff --git a/src/empty.ts b/src/empty.ts",
            "--- a/src/empty.ts",
            "+++ b/src/empty.ts",
            "@@ -1 +0,0 @@",
            "-export const removed = true;",
          ].join("\n"),
          summary: "~ src/empty.ts (+0/-1)",
          files: [{ path: "src/empty.ts", status: "modified", additions: 0, deletions: 1 }],
        },
      },
      config,
      "shallow",
    );
    const rendered = renderReviewContext(context);

    expect(context.changedFiles[0]!.content).toEqual({
      status: "loaded",
      text: "",
      truncated: false,
      render: "full",
    });
    expect(rendered).not.toContain("File content skipped");
    expect(rendered).toContain("```ts\n\n```");
  });

  it("uses diff-only rendering for large added files", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await mkdir("src");
    await writeFile("src/large.txt", "line\n".repeat(500), "utf-8");

    const context = await buildReviewContextFromDiff(
      {
        root: process.cwd(),
        target: { kind: "commit", ref: "HEAD" },
        diff: {
          raw: [
            "diff --git a/src/large.txt b/src/large.txt",
            "new file mode 100644",
            "--- /dev/null",
            "+++ b/src/large.txt",
            "@@ -0,0 +1 @@",
            "+line",
          ].join("\n"),
          summary: "+ src/large.txt (+1/-0)",
          files: [{ path: "src/large.txt", status: "added", additions: 1, deletions: 0 }],
        },
      },
      config,
      "shallow",
    );

    expect(context.changedFiles[0]!.content).toMatchObject({
      status: "loaded",
      render: "diff-only",
    });
  });

  it("represents deleted files as skipped content", async () => {
    const context = await buildReviewContextFromDiff(
      {
        root: process.cwd(),
        target: { kind: "commit", ref: "HEAD" },
        diff: {
          raw: [
            "diff --git a/src/deleted.ts b/src/deleted.ts",
            "--- a/src/deleted.ts",
            "+++ /dev/null",
            "@@ -1 +0,0 @@",
            "-export const removed = true;",
          ].join("\n"),
          summary: "- src/deleted.ts (+0/-1)",
          files: [{ path: "src/deleted.ts", status: "deleted", additions: 0, deletions: 1 }],
        },
      },
      config,
      "shallow",
    );

    expect(context.changedFiles[0]!.content).toEqual({
      status: "skipped",
      reason: "deleted file",
    });
  });

  it("builds commit mode context from an explicit diff", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await mkdir("src");
    await writeFile(
      "src/example.ts",
      ["export function calculateTotal(value: number) {", "  return value + 2;", "}", ""].join(
        "\n",
      ),
      "utf-8",
    );

    const context = await buildReviewContextFromDiff(
      {
        root: process.cwd(),
        target: { kind: "commit", ref: "feature~1" },
        diff: {
          raw: [
            "diff --git a/src/example.ts b/src/example.ts",
            "--- a/src/example.ts",
            "+++ b/src/example.ts",
            "@@ -1,3 +1,3 @@",
            " export function calculateTotal(value: number) {",
            "-  return value + 1;",
            "+  return value + 2;",
            " }",
          ].join("\n"),
          summary: "~ src/example.ts (+1/-1)",
          files: [{ path: "src/example.ts", status: "modified", additions: 1, deletions: 1 }],
        },
      },
      config,
      "shallow",
    );
    const rendered = renderReviewContext(context);

    expect(context.target).toEqual({ kind: "commit", ref: "feature~1" });
    expect(context.changedFiles[0]!.file.path).toBe("src/example.ts");
    expect(context.changedFiles[0]!.changedLines).toEqual([2]);
    expect(rendered).toContain("Mode: commit");
    expect(rendered).toContain("return value + 2");
  });

  it("loads an explicit commit target by its ref", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await writeFile("first.txt", "first\n", "utf-8");
    await execa("git", ["add", "first.txt"]);
    await execa("git", [
      "-c",
      "user.name=DiffOwl Test",
      "-c",
      "user.email=diffowl@example.test",
      "commit",
      "-m",
      "first",
    ]);
    const { stdout: firstCommit } = await execa("git", ["rev-parse", "HEAD"]);

    await writeFile("second.txt", "second\n", "utf-8");
    await execa("git", ["add", "second.txt"]);
    await execa("git", [
      "-c",
      "user.name=DiffOwl Test",
      "-c",
      "user.email=diffowl@example.test",
      "commit",
      "-m",
      "second",
    ]);

    const target = { kind: "commit", ref: firstCommit } as const;
    const context = await buildReviewContext(target, config, "shallow");

    expect(context.target).toEqual(target);
    expect(context.diff.files.map((file) => file.path)).toEqual(["first.txt"]);
  });

  it("loads and renders the last commit target", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await writeFile("latest.txt", "latest\n", "utf-8");
    await execa("git", ["add", "latest.txt"]);
    await execa("git", [
      "-c",
      "user.name=DiffOwl Test",
      "-c",
      "user.email=diffowl@example.test",
      "commit",
      "-m",
      "latest",
    ]);

    const context = await buildReviewContext({ kind: "last-commit" }, config, "shallow");
    const rendered = renderReviewContext(context);

    expect(context.target).toEqual({ kind: "last-commit" });
    expect(context.diff.files.map((file) => file.path)).toEqual(["latest.txt"]);
    expect(rendered).toContain("Mode: last-commit");
  });

  it("loads a branch target from the merge base and pins content to HEAD", async () => {
    const root = await createGitRepository();
    await execa("git", ["branch", "-m", "base"], { cwd: root });
    await writeFile(join(root, "example.ts"), "export const value = 'base';\n", "utf-8");
    await commitAll(root, "base");
    const { stdout: mergeBaseCommit } = await execa("git", ["rev-parse", "HEAD"], { cwd: root });
    await execa("git", ["switch", "-c", "feature"], { cwd: root });
    await writeFile(join(root, "example.ts"), "export const value = 'head';\n", "utf-8");
    await commitAll(root, "feature");
    const { stdout: headCommit } = await execa("git", ["rev-parse", "HEAD"], { cwd: root });
    await execa("git", ["switch", "base"], { cwd: root });
    await writeFile(join(root, "base-only.ts"), "export const baseOnly = true;\n", "utf-8");
    await commitAll(root, "advance base");
    const { stdout: baseCommit } = await execa("git", ["rev-parse", "HEAD"], { cwd: root });
    await execa("git", ["switch", "feature"], { cwd: root });
    await writeFile(join(root, "example.ts"), "export const value = 'dirty';\n", "utf-8");

    const snapshot = await loadReviewSnapshot(root, { kind: "base", ref: "base" });
    const context = await buildReviewContextFromDiff(snapshot, config, "shallow");

    expect(snapshot.target).toEqual({ kind: "base", ref: "base" });
    expect(snapshot.baseCommit).toBe(baseCommit);
    expect(snapshot.mergeBaseCommit).toBe(mergeBaseCommit);
    expect(snapshot.targetCommit).toBe(headCommit);
    expect(snapshot.diff.files.map((file) => file.path)).toEqual(["example.ts"]);
    expect(context.changedFiles[0]?.content).toEqual({
      status: "loaded",
      text: "export const value = 'head';\n",
      truncated: false,
      render: "ast-symbols",
    });
  });

  it("loads a branch target from a linked worktree", { timeout: 15_000 }, async () => {
    const workspace = await mkdtemp(join(tmpdir(), "diffowl-worktree-context-"));
    tempDirs.push(workspace);
    const primary = join(workspace, "primary");
    const linked = join(workspace, "feature-worktree");
    await execa("git", ["init", "--initial-branch=main", primary]);
    await writeFile(join(primary, "example.ts"), "export const value = 'base';\n", "utf-8");
    await commitAll(primary, "base");
    await execa("git", ["worktree", "add", "-b", "feature", linked], { cwd: primary });
    await writeFile(join(linked, "example.ts"), "export const value = 'head';\n", "utf-8");
    await commitAll(linked, "feature");
    const { stdout: linkedHead } = await execa("git", ["rev-parse", "HEAD"], { cwd: linked });
    await writeFile(join(linked, "example.ts"), "export const value = 'dirty';\n", "utf-8");

    const snapshot = await loadReviewSnapshot(linked, { kind: "base", ref: "main" });
    const context = await buildReviewContextFromDiff(snapshot, config, "shallow");

    expect(snapshot.targetCommit).toBe(linkedHead);
    expect(snapshot.diff.files.map((file) => file.path)).toEqual(["example.ts"]);
    expect(context.changedFiles[0]?.content).toMatchObject({
      status: "loaded",
      text: "export const value = 'head';\n",
    });
  });

  it("changes captured branch identity after rebasing onto an advanced base", async () => {
    const root = await createGitRepository();
    await execa("git", ["branch", "-m", "base"], { cwd: root });
    await writeFile(join(root, "example.ts"), "export const value = 'base';\n", "utf-8");
    await commitAll(root, "base");
    await execa("git", ["switch", "-c", "feature"], { cwd: root });
    await writeFile(join(root, "example.ts"), "export const value = 'feature';\n", "utf-8");
    await commitAll(root, "feature");

    const before = await loadReviewSnapshot(root, { kind: "base", ref: "base" });

    await execa("git", ["switch", "base"], { cwd: root });
    await writeFile(join(root, "base-only.ts"), "export const baseOnly = true;\n", "utf-8");
    await commitAll(root, "advance base");
    const { stdout: advancedBase } = await execa("git", ["rev-parse", "HEAD"], { cwd: root });
    await execa("git", ["switch", "feature"], { cwd: root });
    await execa(
      "git",
      ["-c", "user.name=DiffOwl Test", "-c", "user.email=diffowl@example.test", "rebase", "base"],
      { cwd: root },
    );

    const after = await loadReviewSnapshot(root, { kind: "base", ref: "base" });

    expect(after.baseCommit).toBe(advancedBase);
    expect(after.mergeBaseCommit).toBe(advancedBase);
    expect(after.targetCommit).not.toBe(before.targetCommit);
    expect(after.diff.files.map((file) => file.path)).toEqual(["example.ts"]);
  });

  it("renders a smaller shallow context without related files or references", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await mkdir("src");
    await writeFile(
      "src/example.ts",
      ["export function calculateTotal(value: number) {", "  return value + 1;", "}", ""].join(
        "\n",
      ),
      "utf-8",
    );
    await writeFile(
      "src/example.test.ts",
      "import { calculateTotal } from './example.js';\n",
      "utf-8",
    );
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

    await writeFile(
      "src/example.ts",
      ["export function calculateTotal(value: number) {", "  return value + 2;", "}", ""].join(
        "\n",
      ),
      "utf-8",
    );
    await execa("git", ["add", "src/example.ts"]);

    const context = await buildReviewContext({ kind: "staged" }, config, "shallow");
    const rendered = renderReviewContext(context);

    expect(context.relatedFiles).toHaveLength(0);
    expect(context.references).toHaveLength(0);
    expect(rendered).toContain("Review depth: shallow");
    expect(rendered).toContain("Changed AST symbols");
    expect(rendered).not.toContain("Related Files");
    expect(rendered).not.toContain("Import references");
  });

  it("summarizes consecutive changed lines as ranges for added files", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    await writeFile("README.md", "# Fixture\n", "utf-8");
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

    await mkdir("docs");
    await writeFile(
      "docs/large.md",
      Array.from({ length: 189 }, (_, index) => `Line ${index + 1}`).join("\n"),
      "utf-8",
    );
    await execa("git", ["add", "docs/large.md"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    const rendered = renderReviewContext(context);

    expect(rendered).toContain("Changed lines: 1-189");
    expect(rendered).toContain("Full file content omitted because the diff already shows");
    expect(rendered).not.toContain("Changed lines: 1, 2, 3");
  });

  it("keeps supplemental context local to the changed section of a large document", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await execa("git", ["init"]);
    const originalReadme = [
      "# Fixture",
      "",
      ...Array.from({ length: 160 }, (_, index) => `Stable documentation line ${index + 1}`),
    ].join("\n");
    await writeFile("README.md", originalReadme, "utf-8");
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

    const updatedReadme = originalReadme.replace(
      "Stable documentation line 80",
      "Updated documentation line 80",
    );
    await writeFile("README.md", updatedReadme, "utf-8");
    await execa("git", ["add", "README.md"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    const rendered = renderReviewContext(context);

    expect(rendered).toContain("Updated documentation line 80");
    expect(rendered).toContain("Stable documentation line 70");
    expect(rendered).not.toContain("Stable documentation line 1\n");
  });

  it("does not list block-scoped const declarations as file symbols", async () => {
    const root = await createGitRepository();
    await mkdir(join(root, "src"));
    const file = join(root, "src/example.ts");
    const calculateTotal = (tax: number) =>
      [
        "export function calculateTotal(value: number) {",
        `  const localTax = ${tax};`,
        "  return value + localTax;",
        "}",
        "",
      ].join("\n");
    await writeFile(file, calculateTotal(1));
    await commitAll(root, "initial");
    await writeFile(file, calculateTotal(2));
    await execa("git", ["add", "src/example.ts"], { cwd: root });
    process.chdir(root);
    const context = await buildReviewContext({ kind: "staged" }, config);
    const symbols = context.changedFiles[0]!.symbols;

    expect(symbols).toContain("calculateTotal");
    expect(symbols).not.toContain("localTax");
  });

  it("labels top-level variable declarations by their TypeScript keyword", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await mkdir("src");
    await writeFile(
      "src/example.ts",
      ["export const fixed = 1;", "export let mutable = 2;", "export var legacy = 3;", ""].join(
        "\n",
      ),
      "utf-8",
    );

    const context = await buildReviewContextFromDiff(
      {
        root: process.cwd(),
        target: { kind: "commit", ref: "HEAD" },
        diff: {
          raw: [
            "diff --git a/src/example.ts b/src/example.ts",
            "new file mode 100644",
            "--- /dev/null",
            "+++ b/src/example.ts",
            "@@ -0,0 +1,3 @@",
            "+export const fixed = 1;",
            "+export let mutable = 2;",
            "+export var legacy = 3;",
          ].join("\n"),
          summary: "+ src/example.ts (+3/-0)",
          files: [{ path: "src/example.ts", status: "added", additions: 3, deletions: 0 }],
        },
      },
      config,
      "shallow",
    );

    expect(context.changedFiles[0]!.astSymbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "fixed", kind: "const" }),
        expect.objectContaining({ name: "mutable", kind: "let" }),
        expect.objectContaining({ name: "legacy", kind: "var" }),
      ]),
    );
  });

  it("extracts changed AST symbols beyond the stored file-content limit", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);
    await mkdir("src");
    const filler = Array.from(
      { length: 150 },
      (_, index) => `const filler${index} = "${"x".repeat(90)}";`,
    );
    const functionLine = filler.length + 1;
    await writeFile(
      "src/large.ts",
      [...filler, "export function afterContextLimit() {", "  return 2;", "}", ""].join("\n"),
      "utf-8",
    );
    const context = await buildReviewContextFromDiff(
      {
        root,
        target: { kind: "staged" },
        diff: {
          raw: `diff --git a/src/large.ts b/src/large.ts\n--- a/src/large.ts\n+++ b/src/large.ts\n@@ -${functionLine},3 +${functionLine},3 @@\n export function afterContextLimit() {\n-  return 1;\n+  return 2;\n }`,
          summary: "~ src/large.ts (+1/-1)",
          files: [{ path: "src/large.ts", status: "modified", additions: 1, deletions: 1 }],
        },
      },
      config,
      "shallow",
    );

    expect(context.changedFiles[0]!.content).toMatchObject({
      status: "loaded",
      truncated: true,
      text: expect.not.stringContaining("afterContextLimit"),
    });
    expect(context.changedFiles[0]!.symbols).toContain("afterContextLimit");
    expect(context.changedFiles[0]!.astSymbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "afterContextLimit", startLine: functionLine }),
      ]),
    );
  });

  it("extracts AST symbols from JavaScript-family files", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);
    const files = [
      ["js", "jsFunction", "export function"],
      ["jsx", "jsxFunction", "export function"],
      ["mjs", "mjsFunction", "export function"],
      ["cjs", "cjsFunction", "function"],
    ] as const;
    await mkdir("src");
    for (const [extension, name, declaration] of files) {
      await writeFile(
        `src/example.${extension}`,
        `${declaration} ${name}() {\n  return 2;\n}\n`,
        "utf-8",
      );
    }
    const context = await buildReviewContextFromDiff(
      {
        root,
        target: { kind: "staged" },
        diff: {
          raw: files
            .map(
              ([extension, name, declaration]) =>
                `diff --git a/src/example.${extension} b/src/example.${extension}\n--- a/src/example.${extension}\n+++ b/src/example.${extension}\n@@ -1,3 +1,3 @@\n ${declaration} ${name}() {\n-  return 1;\n+  return 2;\n }`,
            )
            .join("\n"),
          summary: files.map(([extension]) => `~ src/example.${extension} (+1/-1)`).join("\n"),
          files: files.map(([extension]) => ({
            path: `src/example.${extension}`,
            status: "modified" as const,
            additions: 1,
            deletions: 1,
          })),
        },
      },
      config,
      "shallow",
    );

    expect(context.diagnostics).toEqual([]);
    expect(
      context.changedFiles.flatMap((file) => file.astSymbols.map((symbol) => symbol.name)),
    ).toEqual(expect.arrayContaining(files.map(([, name]) => name)));
  });

  it("uses each language's declarations, imports and tests from the staged snapshot", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const cases = [
      {
        path: "prices.py",
        test: "tests/test_prices.py",
        language: "python",
        prelude: "from decimal import Decimal",
        name: "price",
        kind: "function",
        before: "@cached\nasync def price(value):",
        body: "    return value + 1",
        after: "\ndef other(): pass",
      },
      {
        path: "balance.go",
        test: "balance_test.go",
        language: "go",
        prelude: 'package bank\nimport (\n  "math"\n)',
        name: "Balance",
        kind: "method",
        before: "func (a Account) Balance(value int) int {",
        body: "  return value + 1",
        after: "}",
      },
      {
        path: "src/fees.rs",
        test: "tests/fees.rs",
        language: "rust",
        prelude: "use std::io;",
        name: "fee",
        kind: "function",
        before: "pub fn fee(value: i32) -> i32 {",
        body: "    value + 1",
        after: "}",
      },
      {
        path: "src/main/java/shop/Cart.java",
        test: "src/test/java/shop/CartTest.java",
        language: "java",
        prelude: "import java.util.List;",
        name: "total",
        kind: "method",
        before: "class Cart {\n  public int total(int value) {",
        body: "    return value + 1;",
        after: "  }\n}",
      },
    ];
    for (const item of cases) {
      for (const path of [item.path, item.test]) await mkdir(dirname(path), { recursive: true });
      await writeFile(item.path, [item.prelude, item.before, item.body, item.after, ""].join("\n"));
      await writeFile(item.test, "TEST_IN_INDEX");
    }
    await commitAll(root, "base");
    for (const item of cases) {
      await writeFile(
        item.path,
        [item.prelude, item.before, item.body.replace("+ 1", "+ 2"), item.after, ""].join("\n"),
      );
      await writeFile(item.test, "UNSTAGED_TEST");
      await execa("git", ["add", item.path]);
      await writeFile(item.path, "UNSTAGED_SOURCE");
    }

    const context = await buildReviewContext({ kind: "staged" }, config);
    const rendered = renderReviewContext(context);
    for (const item of cases) {
      const file = context.changedFiles.find(({ file }) => file.path === item.path)!;
      expect(file.symbols).toContain(item.name);
      expect(file.imports).toEqual([item.prelude.replace("package bank\n", "")]);
      const symbol = file.astSymbols.find((symbol) => symbol.name === item.name)!;
      expect(symbol.kind).toBe(item.kind);
      expect(symbol.text).toContain("value + 2");
      expect(symbol.text).not.toContain("def other");
      expect(rendered).toContain("```" + item.language + "\n");
      expect(context.relatedFiles).toContainEqual(
        expect.objectContaining({ path: item.test, content: "TEST_IN_INDEX" }),
      );
    }
    expect(
      context.changedFiles.find(({ file }) => file.path === "prices.py")!.astSymbols,
    ).toMatchObject([
      { name: "price", startLine: 2, endLine: 4, text: expect.stringContaining("@cached") },
    ]);
    expect(rendered).not.toContain("UNSTAGED");
    expect(context.degradations).toEqual([]);
    expect(existsSync(join(root, ".diffowl/impact"))).toBe(false);
  });

  it("shows staged implementation and build evidence without reading excluded or untracked files", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await mkdir("lib");
    await writeFile("lib/Kernel.h", "int run();\n");
    await writeFile("lib/Kernel.cpp", '#include "Kernel.h"\nint run() { return 7; }\n');
    await writeFile("lib/Kernel.cxx", '#include "Kernel.h"\nlong run() { return 8; }\n');
    await writeFile("lib/secret.cpp", '#include "Kernel.h"\nEXCLUDED\n');
    await writeFile("lib/Kernel.test.h", "EXCLUDED_TEST");
    await writeFile("lib/other.cpp", '#include "MyKernel.h"\n');
    await writeFile("lib/binary.cpp", 'BINARY\0"Kernel.h"');
    await writeFile("lib/link.cpp", "Kernel.h");
    await writeFile("CMakeLists.txt", "add_library(app lib/Kernel.h lib/Kernel.cpp)\n");
    await execa("git", ["add", "."]);
    // Use a real index symlink without requiring Windows symlink privileges.
    const { stdout: link } = await execa("git", ["rev-parse", ":lib/link.cpp"]);
    await execa("git", ["update-index", "--cacheinfo", "120000," + link + ",lib/link.cpp"]);
    await execa("git", ["commit", "-qm", "base"]);
    await writeFile("lib/Kernel.h", "long run();\n");
    await execa("git", ["add", "lib/Kernel.h"]);
    await writeFile("lib/Kernel.cpp", "UNSTAGED");
    await writeFile("lib/extra.cpp", '#include "Kernel.h"\nUNTRACKED');

    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    const policy = { ...config, exclude: ["**/secret.cpp", "**/*.test.*"] };
    const context = await buildReviewContextFromDiff(snapshot, policy);
    const rendered = renderReviewContext(context);
    expect(context.relatedFiles.map((file) => file.path).sort()).toEqual([
      "CMakeLists.txt",
      "lib/Kernel.cpp",
      "lib/Kernel.cxx",
    ]);
    expect(rendered).toContain("2: int run() { return 7; }");
    expect(rendered).toContain("1: add_library(app lib/Kernel.h lib/Kernel.cpp)");
    expect(rendered).not.toMatch(/UNSTAGED|EXCLUDED|UNTRACKED|BINARY/);
    expect(context.references).toEqual([]);
    expect(context.degradations).toEqual([]);
    expect((await buildReviewContextFromDiff(snapshot, policy, "shallow")).relatedFiles).toEqual(
      [],
    );
    const scoped = await buildReviewContextFromDiff(snapshot, { ...policy, include: ["lib/**"] });
    expect(scoped.relatedFiles.map((file) => file.path)).toEqual([
      "lib/Kernel.cpp",
      "lib/Kernel.cxx",
    ]);
  });

  it.each(["deleted", "renamed"] as const)(
    "finds stale includes for a %s header in the old directory",
    async (status) => {
      const root = await createGitRepository();
      process.chdir(root);
      await mkdir("lib");
      await writeFile("lib/Kernel.h", "int run();\n");
      await writeFile("lib/use.cpp", '#include "Kernel.h"\n');
      await writeFile("CMakeLists.txt", "add_library(app lib/Kernel.h)\n");
      await commitAll(root, "base");
      await execa(
        "git",
        status === "deleted" ? ["rm", "lib/Kernel.h"] : ["mv", "lib/Kernel.h", "Api.h"],
      );
      await writeFile("lib/use.cpp", "UNSTAGED\n");
      const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
      expect(snapshot.diff.files[0]?.status).toBe(status);
      const context = await buildReviewContextFromDiff(snapshot, config);
      expect(context.relatedFiles.map((file) => file.path).sort()).toEqual([
        "CMakeLists.txt",
        "lib/use.cpp",
      ]);
      expect(renderReviewContext(context)).toContain('1: #include "Kernel.h"');
      const excluded = await buildReviewContextFromDiff(snapshot, {
        ...config,
        exclude: ["lib/Kernel.h"],
      });
      expect(excluded.relatedFiles).toEqual([]);
    },
  );

  it("finds source that still includes a renamed test header", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("Kernel.test.h", "int run_fixture();\n");
    await writeFile("Kernel.cpp", '#include "Kernel.test.h"\n');
    await commitAll(root, "base");
    await execa("git", ["mv", "Kernel.test.h", "Api.test.h"]);
    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.relatedFiles.map((file) => file.path)).toEqual(["Kernel.cpp"]);
  });

  it("collects source excerpts and import references in SHA-256 repositories", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-sha256-"));
    tempDirs.push(root);
    process.chdir(root);
    await execa("git", ["init", "--object-format=sha256"]);
    await writeFile("kernel.cpp", '#include "kernel.h"\n');
    await writeFile(
      "caller.ts",
      "import { calculateTotal } from './fees.js';\ncalculateTotal();\n",
    );
    await commitAll(root, "base");
    await writeFile("kernel.h", "int run();\n");
    await writeFile("fees.ts", "export function calculateTotal() { return 3; }\n");
    await execa("git", ["add", "fees.ts", "kernel.h"]);
    for (const target of [{ kind: "staged" }, { kind: "commit", ref: "HEAD" }] as const) {
      if (target.kind === "commit") await commitAll(root, "change");
      const context = await buildReviewContext(target, config);
      expect(context.degradations).toEqual([]);
      expect(context.relatedFiles.map((file) => file.path)).toContain("kernel.cpp");
      expect(context.references.flatMap((ref) => ref.matches.map((match) => match.path))).toContain(
        "caller.ts",
      );
    }
  });

  it("matches dollar-prefixed names and keeps same-stem candidates local to their directory", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await mkdir("sub");
    await writeFile("checkout.php", "echo $user_id, $team_id;\n");
    await writeFile("widget.dat", "unrelated file mentions shop.php\n");
    await commitAll(root, "base");
    await writeFile("shop.php", "save($user_id, $team_id);\n");
    await writeFile("sub/widget.c", "int id;\n");
    await execa("git", ["add", "."]);
    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.relatedFiles.map((file) => file.path)).toEqual(["checkout.php"]);
  });

  it("matches sibling templates and names used in interpolated strings", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("config.h.in", "// generates config.h\n");
    await writeFile("deploy.sh", "# Generated from deploy.sh.in\n");
    await writeFile("paths.kt", 'val sourceDirectory = "src"\nval targetDirectory = "out"\n');
    await commitAll(root, "base");
    await writeFile("config.h", "int value;\n");
    await writeFile("deploy.sh.in", "echo ready\n");
    await writeFile("command.kt", 'val path = "$sourceDirectory/$targetDirectory"\n');
    await execa("git", ["add", "."]);
    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.relatedFiles.map((file) => file.path)).toEqual([
      "config.h.in",
      "deploy.sh",
      "paths.kt",
    ]);
  });

  it("matches short declaration names as whole identifiers", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("file.go", "package fs\nfunc Open() bool {\n return true\n}\n");
    await writeFile("read.go", "package fs\nfunc read() { Open() }\n");
    await writeFile("decoy.go", "package fs\nfunc decoy() { ReOpen() }\n");
    await commitAll(root, "base");
    await writeFile("file.go", "package fs\nfunc Open() bool {\n return false\n}\n");
    await execa("git", ["add", "file.go"]);
    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.relatedFiles).toMatchObject([{ path: "read.go", reason: "Mentions Open" }]);
  });

  it("omits evidence when the only match cannot fit in the numbered excerpt", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("huge.cpp", "Unrelated\n" + " ".repeat(2000) + '#include "Api.h"\n');
    await writeFile("crowded.cpp", "packet_width" + " ".repeat(1575) + '\n#include "Api.h"\n');
    await commitAll(root, "base");
    await writeFile("Api.h", "int run(int packet_width);\n");
    await execa("git", ["add", "Api.h"]);
    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.relatedFiles).toEqual([]);
  });

  it("uses the name of an enclosing declaration for a body-only change", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("fees.py", "def calculate_fee(amount):\n    return amount * 2\n");
    await writeFile("checkout.py", "from fees import calculate_fee\nfee = calculate_fee(amount)\n");
    await writeFile("other.py", "def recalculate_fee(amount): pass\n");
    await commitAll(root, "base");
    await writeFile("fees.py", "def calculate_fee(amount):\n    return amount * 3\n");
    await execa("git", ["add", "fees.py"]);

    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.relatedFiles).toMatchObject([
      {
        path: "checkout.py",
        reason: "Mentions calculate_fee",
        content: expect.stringContaining("2: fee = calculate_fee(amount)"),
      },
    ]);
  });

  it("finds matching names in a pinned commit even for an unknown language", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("engine.lang", "old\n");
    await writeFile("consumer.lang", "noop\n".repeat(500) + "call scaleVector(packet_width)\n");
    await writeFile("decoy.lang", "packet_width = 1\n");
    await commitAll(root, "base");
    await writeFile("engine.lang", "def scaleVector(packet_width)\n");
    await commitAll(root, "change");
    const snapshot = await loadReviewSnapshot(root, { kind: "commit", ref: "HEAD" });
    await writeFile("consumer.lang", "LATER\n");
    await commitAll(root, "later");
    const context = await buildReviewContextFromDiff(snapshot, config);
    expect(context.relatedFiles).toMatchObject([
      {
        path: "consumer.lang",
        content: expect.stringContaining("501: call scaleVector(packet_width)"),
      },
    ]);
    expect(context.relatedFiles[0]!.content.length).toBeLessThan(500);
    expect(context.relatedFiles[0]!.reason).toContain("scaleVector");
    expect(context.diagnostics).toEqual([]);
    expect(context.degradations).toEqual([]);
  });

  it("prioritizes the same-stem implementation in a crowded component directory", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    const use = 'import Cart from "./Cart.svelte";\n';
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => writeFile(`Another${i}.ts`, "unrelated\n")),
    );
    await writeFile("Cart.js", use + "x".repeat(150_000));
    await writeFile("Cart.ts", use);
    await commitAll(root, "base");
    await writeFile("Cart.svelte", "<section>Cart</section>\n");
    await execa("git", ["add", "Cart.svelte"]);
    const context = await buildReviewContext({ kind: "staged" }, config);
    expect(context.relatedFiles.map((file) => file.path)).toEqual(["Cart.ts"]);
  });

  it("bounds supplemental files and keeps the diff when Git cannot list neighbors", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    for (let i = 0; i < 6; i++) {
      await writeFile(`caller${i}.zig`, 'const api = @import("engine.zig");\n' + "x".repeat(2000));
    }
    await commitAll(root, "base");
    await writeFile("engine.zig", "pub const answer = 42;\n");
    await execa("git", ["add", "engine.zig"]);
    const snapshot = await loadReviewSnapshot(root, { kind: "staged" });
    const context = await buildReviewContextFromDiff(snapshot, config);
    expect(context.relatedFiles).toHaveLength(4);
    for (const file of context.relatedFiles) {
      expect(file.content).toContain('1: const api = @import("engine.zig");');
      expect(file.content.length).toBeLessThanOrEqual(1600);
    }
    // Four truncated excerpts and two matches beyond the file limit.
    expect(context.degradations).toEqual([{ code: "related-file-truncated", count: 6 }]);

    const unavailable = {
      ...snapshot.source,
      readCandidates(): never {
        throw new Error("unavailable");
      },
    };
    const fallback = await buildReviewContextFromDiff({ ...snapshot, source: unavailable }, config);
    expect(fallback.relatedFiles).toEqual([]);
    expect(fallback.diagnostics).toContainEqual(
      expect.stringContaining("supplemental related files"),
    );
    expect(renderReviewContext(fallback)).toContain("+pub const answer = 42;");
    expect(fallback.degradations).toEqual([]);
  });

  it("reviews unparsed code without blocking coverage or inventing JavaScript metadata", async () => {
    const root = await createGitRepository();
    process.chdir(root);
    await writeFile("example.rb", "def calculate_total(value)\n  value + 2\nend\n");
    await writeFile("README.md", "# Fixture\n\nimport imaginary\nexport const fake = 1;\n");
    await execa("git", ["add", "."]);
    const context = await buildReviewContext({ kind: "staged" }, config);
    const rendered = renderReviewContext(context);

    expect(rendered).toContain("value + 2");
    expect(rendered).toContain("export const fake");
    expect(rendered).not.toContain("Imports:");
    expect(rendered).not.toContain("Symbols:");
    expect(rendered).not.toContain("Changed AST symbols");
    expect(context.diagnostics).toHaveLength(1);
    expect(context.diagnostics[0]).toContain("ruby");
    expect(context.degradations).toEqual([]);
  });

  it("does not classify shell files as C headers by suffix", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
    tempDirs.push(root);
    process.chdir(root);

    await writeFile("script.sh", "echo hello\n", "utf-8");

    const context = await buildReviewContextFromDiff(
      {
        root: process.cwd(),
        target: { kind: "commit", ref: "HEAD" },
        diff: {
          raw: [
            "diff --git a/script.sh b/script.sh",
            "--- a/script.sh",
            "+++ b/script.sh",
            "@@ -1 +1 @@",
            "-echo goodbye",
            "+echo hello",
          ].join("\n"),
          summary: "~ script.sh (+1/-1)",
          files: [{ path: "script.sh", status: "modified", additions: 1, deletions: 1 }],
        },
      },
      config,
      "shallow",
    );

    expect(context.diagnostics).toEqual([]);
  });
});

async function createGitRepository(...initArgs: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "diffowl-context-"));
  tempDirs.push(root);
  await execa("git", ["init", ...initArgs], { cwd: root });
  return root;
}

async function commitAll(root: string, message: string): Promise<void> {
  await execa("git", ["add", "."], { cwd: root });
  await execa(
    "git",
    [
      "-c",
      "user.name=DiffOwl Test",
      "-c",
      "user.email=diffowl@example.test",
      "commit",
      "-m",
      message,
    ],
    { cwd: root },
  );
}
