import { createHash } from "node:crypto";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execa } from "execa";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ReviewExecutor } from "../review/types.js";
import { parseEvalCaseJson, validateEvalCaseSemantics } from "./case-types.js";
import { runEvalCommand } from "./command.js";
import { loadEvalCorpus } from "./corpus.js";
import { parseEvalJson } from "./json-types.js";
import { parseEvalResultsDocument } from "./report-types.js";
import { runEvalCaseBoth } from "./runner.js";

const metadata = {
  id: "boundary",
  language: "typescript",
  category: "bug",
  description: "Accepts an index equal to the length.",
  expected: [{ file: "index.ts", line: 1 }],
  source: { kind: "history", commit: "abcdef0123" },
};

describe("history cases", () => {
  it.each([
    { source: { kind: "history", commit: "HEAD~1" } },
    { source: { kind: "history", commit: "--help" } },
    { source: { kind: "other", commit: "abcdef0123" } },
    { target: "staged" },
    { steps: [{ patchPath: "change.patch" }] },
    { identity: { kind: "keep-distinct" } },
    { tags: ["identity:recognize-same"] },
  ])("rejects incompatible case data %j before reading Git", (overrides) => {
    expect(() =>
      validateEvalCaseSemantics(parseEvalCaseJson({ ...metadata, ...overrides })),
    ).toThrow(/source|history/i);
  });

  it("rejects a caller's Git bindings before a review can see a different repository", async () => {
    const { root, suite } = await createSuite();
    vi.stubEnv("GIT_DIR", join(root, ".git"));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    await expect(loadEvalCorpus(suite)).rejects.toThrow(/GIT_DIR/);
  });

  it("keeps history cases separate from patch fixtures", async () => {
    const { suite } = await createSuite();
    const fixture = "harmless-trim";
    await cp(join(import.meta.dirname, "../../eval/corpus", fixture), join(suite, fixture), {
      recursive: true,
    });
    await expect(loadEvalCorpus(suite)).rejects.toThrow(/separate corpus/);
  });

  it("resolves a commit prefix even when a branch with that name points to the fix", async () => {
    const { git, suite, commit, fix } = await createSuite();
    await git("branch", commit.slice(0, 10), fix);
    const corpus = await loadEvalCorpus(suite);
    expect(corpus.cases[0]?.source).toMatchObject({ kind: "history", commit });
  });

  it("rejects missing objects and blobs before running trials", async () => {
    const { git, suite, writeCase } = await createSuite();
    await writeCase("f".repeat(40));
    await expect(loadEvalCorpus(suite)).rejects.toThrow(/not found/);
    await writeCase(await git("rev-parse", "HEAD:index.ts"));
    await expect(loadEvalCorpus(suite)).rejects.toThrow(/not a commit/);
  });

  it("rejects a commit on local main when it is absent from origin/main", async () => {
    const { git, suite, commit } = await createSuite();
    await git("update-ref", "refs/remotes/origin/main", `${commit}^`);
    await expect(loadEvalCorpus(suite)).rejects.toThrow(/not reachable/);
  });

  it("rejects shallow history that would turn a change into a root commit", async () => {
    const { root, suite, commit } = await createSuite();
    await writeFile(join(root, ".git", "shallow"), `${commit}\n`);
    await expect(loadEvalCorpus(suite)).rejects.toThrow(/shallow/);
  });

  it("reviews the pinned change in both modes with the suite policy and records its identity", async () => {
    const { root, suite, commit, fix, caseJson, git } = await createSuite();
    const directories: string[] = [];
    const executor: ReviewExecutor = {
      async execute({ review }) {
        directories.push(review.directory);
        const cwd = review.directory;
        expect(basename(cwd)).not.toContain(metadata.id);
        expect(review.target.kind).toBe("last-commit");
        expect(review.config).toMatchObject({
          min_confidence: "high",
          focus: ["correctness"],
          context: { depth: "shallow" },
        });
        expect((await execa("git", ["rev-parse", "HEAD"], { cwd })).stdout).toBe(commit);
        expect((await execa("git", ["remote"], { cwd })).stdout).toBe("");
        expect(
          (await execa("git", ["cat-file", "-e", fix], { cwd, reject: false })).exitCode,
        ).not.toBe(0);
        expect(await readFile(join(cwd, "index.ts"), "utf8")).toContain("i <= n");
        expect(review.localContext ?? review.userPrompt).toContain("i <= n");
        return {
          timings: [],
          review: {
            sessionId: "test",
            report: {
              summary: "Boundary error.",
              findings: [
                {
                  file: "index.ts",
                  line: 1,
                  severity: "warning",
                  confidence: "high",
                  title: "Invalid index",
                  body: "The last index is n - 1.",
                },
              ],
            },
          },
        };
      },
    };
    let output = "";
    const errors: string[] = [];
    const exit = await runEvalCommand(
      { corpus: suite, mode: "both", format: "json", depth: "shallow" },
      {
        cwd: () => root,
        readDiffOwlVersion: async () => "test",
        getBackendVersion: async () => null,
        stdoutWrite: (text) => {
          output += text;
        },
        stderrWrite: (text) => {
          errors.push(text);
        },
        runCaseBoth: (evalCase, options) => runEvalCaseBoth(evalCase, options, { executor }),
      },
    );
    expect(exit, errors.join("\n")).toBe(0);
    const document = parseEvalResultsDocument(parseEvalJson(output));
    const result = document.cases[0]!;
    for (const mode of [result.diffowl, result.baseline]) {
      expect(mode?.run.trials[0]?.error).toBeUndefined();
      expect(mode?.score.trials[0]?.counts.tp).toBe(1);
    }
    expect(document.manifest).toMatchObject({
      min_confidence: "high",
      focus: ["correctness"],
      depth: "shallow",
    });
    expect(document.manifest.cases).toEqual([
      {
        id: metadata.id,
        source: { kind: "history", commit },
        case_json_hash: createHash("sha256").update(caseJson).digest("hex"),
        patch_hash: result.patch_hash,
      },
    ]);
    expect(result.patch_hash).toBe(createHash("sha256").update(`history:${commit}`).digest("hex"));
    expect(new Set(directories).size).toBe(2);
    for (const dir of directories)
      await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git("rev-parse", "HEAD")).toBe(fix);
  });
});

async function createSuite() {
  const root = await mkdtemp(join(tmpdir(), "diffowl-history-suite-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await execa("git", args, { cwd: root })).stdout;
  await git("init", "-b", "main");
  await git("config", "user.email", "eval@diffowl.local");
  await git("config", "user.name", "DiffOwl Eval");
  await writeFile(join(root, ".diffowl.yml"), "unknown_historical_key: true\n");
  const path = join(root, "index.ts");
  const original = "export const valid = (i: number, n: number) => i < n;\n";
  await writeFile(path, original);
  await git("add", ".");
  await git("commit", "-m", "base");
  await writeFile(path, original.replace("i < n", "i <= n"));
  await git("commit", "-am", "introduce bug");
  const commit = await git("rev-parse", "HEAD");
  await writeFile(path, original);
  await git("commit", "-am", "fix bug");
  const fix = await git("rev-parse", "HEAD");

  const suite = join(root, "history");
  const caseDir = join(suite, metadata.id);
  await mkdir(caseDir, { recursive: true });
  await writeFile(join(suite, ".diffowl.yml"), "min_confidence: high\nfocus: [correctness]\n");
  async function writeCase(id: string) {
    const json = JSON.stringify({ ...metadata, source: { kind: "history", commit: id } });
    await writeFile(join(caseDir, "case.json"), json);
    return json;
  }
  const caseJson = await writeCase(commit.slice(0, 10));
  return { root, suite, commit, fix, caseJson, git, writeCase };
}
