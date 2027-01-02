import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as repositoryGuard from "../codex/repository-guard.js";
import { duringFinalCheck } from "../codex/repository-guard.test-support.js";
import { DiffOwlConfigSchema } from "../config.js";
import { openStagedIndex } from "../git/diff.js";
import { loadReviewSnapshot, type LoadedReviewSnapshot } from "../review/context.js";
import { ReviewCancelledError, ReviewTimeoutError } from "../review/errors.js";
import { REVIEW_AGENT_NATIVE_JSON_PROMPT, REVIEW_INPUT_LIMIT_CHARS } from "../review/prompt.js";
import type { ReviewExecutorOptions, ReviewOptions } from "../review/types.js";
import { holdTimeLimits, REVIEW_LIMIT_MS, waitDuring } from "../test/time-limits.js";
import { createAntigravityReviewExecutor } from "./executor.js";
import * as runtime from "./runtime.js";
import * as windowsJob from "./windows-job.js";

const fixture = fileURLToPath(new URL("./fixtures/mock-agy.mjs", import.meta.url));
const roots: string[] = [];
const WINDOWS = process.platform === "win32";
const MACOS = process.platform === "darwin";
// Elsewhere, DiffOwl checks the user's own profile and refuses customizations.
const ISOLATED = WINDOWS || MACOS;
const temporaryRoot = tmpdir();
// Starting processes is slower on Windows.
const LONG_TEST_MS = WINDOWS ? 120_000 : 20_000;
if (WINDOWS) vi.setConfig({ testTimeout: 90_000 });

async function stagedSnapshot(root: string) {
  const index = await openStagedIndex(root);
  onTestFinished(index.dispose);
  return loadReviewSnapshot(root, { kind: "staged" }, { indexFile: index.path });
}

// The launcher takes about a second for each command and does not affect how a review is judged.
// The tests that call useWindowsJob run whole reviews with it.
beforeEach(() => {
  if (WINDOWS) vi.spyOn(windowsJob, "windowsJobCommand").mockImplementation((command) => command);
});

function useWindowsJob(): void {
  if (WINDOWS) vi.mocked(windowsJob.windowsJobCommand).mockRestore();
}

/** Makes DiffOwl unable to confirm that the review command's processes stopped. */
function failProcessCleanup() {
  const { runCommand } = runtime;
  const failure = new Error("synthetic cleanup failure.");
  return vi.spyOn(runtime, "runCommand").mockImplementation(async (...args) => {
    const isReview = args[6] !== undefined;
    if (!isReview) return runCommand(...args);
    const error = await runCommand(...args).then(
      () => failure,
      (cause: Error) => cause,
    );
    throw new runtime.AntigravityCleanupError(error, failure);
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

describe("Antigravity review executor", () => {
  it("reports the configured executable version or why the workspace cannot be used", async () => {
    const setup = await repository();
    vi.stubEnv("DIFFOWL_ANTIGRAVITY_EXECUTABLE", process.execPath);
    expect(await runtime.getInstalledAntigravityVersion()).toBe(process.versions.node);
    // Only Linux refuses a temporary directory because of what surrounds it.
    setTemporaryRoot(setup.directory);
    if (ISOLATED)
      expect(await runtime.getInstalledAntigravityVersion()).toBe(process.versions.node);
    else
      await expect(runtime.getInstalledAntigravityVersion()).rejects.toThrow(
        "outside any Git worktree",
      );
  });

  it("keeps a missing agy quiet even when the temporary directory does not exist", async () => {
    const setup = await repository();
    setTemporaryRoot(join(setup.root, "missing"));
    vi.stubEnv("DIFFOWL_ANTIGRAVITY_EXECUTABLE", undefined);
    vi.stubEnv("PATH", setup.home);
    expect(await runtime.getInstalledAntigravityVersion()).toBeNull();
  });

  it.skipIf(WINDOWS)("leaves executable selection on PATH to the operating system", async () => {
    const setup = await repository();
    await writeFile(join(setup.home, "agy"), "not executable", { mode: 0o644 });
    await writeFile(join(setup.root, "agy"), "#!/bin/sh\necho 1.6.3\n", { mode: 0o755 });
    vi.stubEnv("DIFFOWL_ANTIGRAVITY_EXECUTABLE", undefined);
    vi.stubEnv("PATH", `${setup.home}:${setup.root}`);
    expect(await runtime.getInstalledAntigravityVersion()).toBe("1.6.3");
  });

  it("identifies a configured executable that cannot be found", async () => {
    const setup = await repository();
    vi.stubEnv("DIFFOWL_ANTIGRAVITY_EXECUTABLE", join(setup.home, "missing.exe"));
    await expect(runtime.getInstalledAntigravityVersion()).rejects.toThrow(
      "DIFFOWL_ANTIGRAVITY_EXECUTABLE",
    );
  });

  it.skipIf(WINDOWS)("distinguishes a missing interpreter from a missing agy", async () => {
    const setup = await repository();
    const executable = join(setup.home, "agy");
    await writeFile(executable, "#!/missing-diffowl-interpreter\n", { mode: 0o755 });
    vi.stubEnv("PATH", setup.home);
    for (const override of [undefined, executable, "../home/agy"]) {
      vi.stubEnv("DIFFOWL_ANTIGRAVITY_EXECUTABLE", override);
      await expect(runtime.getInstalledAntigravityVersion()).rejects.toThrow(
        "interpreter or dynamic loader",
      );
    }
  });

  it.skipIf(WINDOWS)("reports a failed version command without echoing its output", async () => {
    const setup = await repository();
    const executable = join(setup.home, "agy");
    await writeFile(executable, "#!/bin/sh\necho private >&2\nexit 7\n", { mode: 0o755 });
    vi.stubEnv("DIFFOWL_ANTIGRAVITY_EXECUTABLE", executable);
    await expect(runtime.getInstalledAntigravityVersion()).rejects.toThrow(
      /^agy --version exited with code 7\.$/,
    );
  });

  it("runs a shallow native-schema review in a temporary workspace with a resolved model", async () => {
    useWindowsJob();
    const setup = await repository();
    const evidence = join(setup.root, "request.json");
    vi.stubEnv("MOCK_AGY_MODE", "signed-out");
    vi.stubEnv("MOCK_AGY_EVIDENCE", "unused");
    const result = await run(
      setup,
      "success",
      {
        MOCK_AGY_EVIDENCE: evidence,
        GEMINI_API_KEY: "synthetic-not-a-key",
        GOOGLE_API_KEY: "synthetic-not-a-key",
        AGY_ENDPOINT: "https://example.invalid",
      },
      { model: "gemini-neon-high", reasoningVariant: "high" },
    );
    expect(result).toMatchObject({
      review: {
        report: { summary: "Synthetic review", findings: [] },
        sessionId: "agy-fixture-conversation",
      },
    });
    expect(result.effectiveModel).toBeUndefined();
    expect(result.review.usage).toBeUndefined();
    const request = JSON.parse(await readFile(evidence, "utf8"));
    expect(request.args).toEqual(
      expect.arrayContaining([
        "--model",
        "gemini-4-neon-high",
        "--effort",
        "high",
        "--json-schema",
        "--disable-slash-commands",
      ]),
    );
    const settings = JSON.parse(request.args[request.args.indexOf("--settings") + 1]);
    expect(settings.trustedWorkspaces).toEqual([request.cwd]);
    expect(request.args[request.args.indexOf("--agent") + 1]).toBe("diffowl-review");
    expect(request.instructions).toContain("tools: [finish]");
    expect(request.instructions).toContain("excludeDefaultComponents: true");
    expect(request.instructions).toContain(REVIEW_AGENT_NATIVE_JSON_PROMPT);
    expect(request.instructions).not.toContain("Synthetic local context");
    expect(settings.toolPermission).toBe("strict");
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining(["read_file(*)", "write_file(*)", "command(*)", "mcp(*)"]),
    );
    expect(request.prompt.event).toBe("user");
    expect(request.prompt.message.content).not.toContain(REVIEW_AGENT_NATIVE_JSON_PROMPT);
    expect(request.prompt.message.content).toContain("Synthetic local context");
    expect(request.cwd).not.toBe(setup.directory);
    expect(request.args.join(" ")).not.toContain("Synthetic local context");
    expect(request.leakedEnvironment).toEqual([]);
    await expect(stat(request.cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it(
    "searches and reads only eligible Git blobs, preserving the evidence through repair",
    async () => {
      const setup = await repository();
      const { root, directory } = setup;
      const git = (...args: string[]) => execa("git", args, { cwd: directory });
      const put = (path: string, content: string) => writeFile(join(directory, path), content);
      const forbidden = "PRICE_CONTRACT forbidden";
      await put("../outside.ts", forbidden);
      await put(".gitignore", "ignored.ts\n");
      await put("ignored.ts", forbidden);
      await put(".env", forbidden);
      await put("AGENTS.md", forbidden);
      await mkdir(join(directory, "dist"));
      await put("dist/excluded.ts", forbidden);
      await put("component.svelte", forbidden);
      await put("interface.pyi", forbidden);
      await put("view.vue", forbidden);
      await put("credentials.json", forbidden);
      await put("secrets.ts", forbidden);
      await put("oversized.ts", forbidden.padEnd(600_000, "x"));
      await put("binary.ts", forbidden + "\0");
      await writeFile(
        join(directory, "invalid.ts"),
        Buffer.concat([Buffer.from(forbidden), Buffer.of(0xff)]),
      );
      // Later copies of the first hit must not crowd the contract out of the search window.
      await put("a.ts", "PRICE_CONTRACT");
      for (let i = 0; i < 16; i++) await put(`z${i}.ts`, "PRICE_CONTRACT");
      await put("contract-base.ts", "PRICE_CONTRACT\nproof=committed");
      await git("add", ".");
      // Windows needs extra privileges to create a symlink on disk. Git can record one without it.
      const link = await execa("git", ["hash-object", "-w", "--stdin"], {
        cwd: directory,
        input: "../outside.ts",
      });
      await git("update-index", "--add", "--cacheinfo", `120000,${link.stdout},link.ts`);
      await git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "initial",
      );
      const { stdout: sha } = await git("rev-parse", "HEAD");
      await git("rm", "-q", "contract-base.ts");
      await put("contract-new.ts", "PRICE_CONTRACT\nproof=staged");
      await git("add", "contract-new.ts");
      await put("contract-new.ts", forbidden);
      await put("untracked.ts", forbidden);
      const evidence = join(root, "request.json");
      for (const [snapshot, expected] of [
        [await stagedSnapshot(directory), "staged"],
        [await loadReviewSnapshot(directory, { kind: "commit", ref: sha }), "committed"],
      ] as const) {
        const result = await run(
          setup,
          "explore",
          { MOCK_AGY_EVIDENCE: evidence },
          { depth: "default", snapshot },
        );
        expect(result.review.report.summary).toBe(expected);
        const request = JSON.parse(await readFile(evidence, "utf8"));
        expect(request.prompt.message.content).not.toContain("forbidden");
        expect(request.prompt.message.content).not.toContain("outside.ts:1");
        expect(request.prompt.message.content).toContain("Previous review document:");
        expect(request.instructions).toContain("tools: [finish]");
        expect(request.instructions).not.toContain("proof=");
        expect(
          JSON.parse(request.args[request.args.indexOf("--settings") + 1]).permissions.deny,
        ).toContain("read_file(*)");
      }
    },
    LONG_TEST_MS,
  );

  it(
    "finds source when tests could fill the search window and its matches",
    async () => {
      const setup = await repository();
      const { directory } = setup;
      const git = (...args: string[]) => execa("git", args, { cwd: directory });
      await writeFile(
        join(directory, "a.test.ts"),
        "PRICE_CONTRACT case\n".repeat(20) + "read=test",
      );
      await writeFile(join(directory, "contract-price.ts"), "PRICE_CONTRACT\nproof=source");
      await git("add", ".");
      // One small blob under many paths fills the window without writing 10,000 files.
      const { stdout: blob } = await git("rev-parse", ":sample.ts");
      const paths = Array.from({ length: 10_000 }, (_, i) => `b/${i}.test.ts`);
      const entries = paths.map((path) => `100644 ${blob}\t${path}\n`).join("");
      await execa("git", ["update-index", "--index-info"], { cwd: directory, input: entries });
      // Without this, every repository check would diff 10,000 deleted files.
      await execa("git", ["update-index", "--skip-worktree", "--stdin"], {
        cwd: directory,
        input: paths.join("\n"),
      });
      const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
      await git(...identity, "commit", "-qm", "initial");

      const snapshot = await loadReviewSnapshot(directory, { kind: "commit", ref: "HEAD" });
      const evidence = join(setup.root, "tests.json");
      const env = { MOCK_AGY_EVIDENCE: evidence };
      const result = await run(setup, "explore-tests", env, { depth: "default", snapshot });
      expect(result.review.report.summary).toBe("source");
      // Only the requested read can show this line. The search never matches it.
      expect(await readFile(evidence, "utf8")).toContain("read=test");
    },
    LONG_TEST_MS,
  );

  it.each(["restage", "commit", "intent-to-add"])(
    "rejects a stale staged diff after %s",
    async (change) => {
      const setup = await repository();
      const git = (...args: string[]) => execa("git", args, { cwd: setup.directory });
      if (change === "intent-to-add") {
        await writeFile(join(setup.directory, "empty.ts"), "");
        await git("add", "-N", "empty.ts");
      }
      const snapshot = await stagedSnapshot(setup.directory);
      if (change === "commit") {
        await git(
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "-qm",
          "initial",
        );
      } else if (change === "intent-to-add") {
        await git("add", "empty.ts");
      } else {
        await writeFile(join(setup.directory, "sample.ts"), "later edit");
        await git("add", "sample.ts");
      }
      expect(await snapshot.source.read("sample.ts", 100)).toEqual({
        status: "loaded",
        content: "export const value = 1;\n",
      });
      for (const depth of ["shallow", "default"] as const) {
        await expect(run(setup, "success", {}, { depth, snapshot })).rejects.toThrow(
          "changed while preparing",
        );
      }
    },
  );

  it(
    "requires an explicit final response and fits extra evidence around the complete diff",
    async () => {
      const setup = await repository();
      await writeFile(join(setup.directory, "sample.ts"), "start-of-excerpt" + "x".repeat(12_000));
      await execa("git", ["add", "sample.ts"], { cwd: setup.directory });
      const snapshot = await stagedSnapshot(setup.directory);
      const options = { depth: "default", snapshot } as const;
      const repaired = await run(setup, "missing-requests", {}, options);
      expect(repaired.review.report.summary).toBe("Repaired review");
      const evidence = join(setup.root, "bounded.json");
      const userPrompt = "Complete diff".padEnd(REVIEW_INPUT_LIMIT_CHARS - 400, "x");
      await run(setup, "bounded", { MOCK_AGY_EVIDENCE: evidence }, { ...options, userPrompt });
      const { prompt } = JSON.parse(await readFile(evidence, "utf8"));
      expect(prompt.message.content.startsWith(userPrompt)).toBe(true);
      expect(prompt.message.content).toContain("start-of-excerpt");
      expect(prompt.message.content).toContain("truncated");
      expect(prompt.message.content.length).toBeLessThanOrEqual(REVIEW_INPUT_LIMIT_CHARS);
    },
    LONG_TEST_MS,
  );

  it(
    "keeps numbered excerpts and lets the reviewer finish after the last batch",
    async () => {
      const setup = await repository();
      const snapshot = await stagedSnapshot(setup.directory);
      const evidence = join(setup.root, "last-batch.json");
      const turns: number[] = [];
      const phases: string[] = [];
      const sessions: string[] = [];
      const result = await run(
        setup,
        "last-batch",
        { MOCK_AGY_EVIDENCE: evidence },
        {
          depth: "default",
          snapshot,
          onTelemetry(event) {
            if (event.type !== "phase") return;
            if (event.phase === "turn-start") turns.push(event.attempt!);
            if (event.phase === "validation-repair" || event.phase === "tool-activity")
              phases.push(event.phase);
          },
          onProgress(event) {
            if (event.type === "session") sessions.push(event.message);
          },
        },
      );
      expect(turns).toEqual([1, 2, 3, 4, 5]);
      expect(phases).toEqual([
        "tool-activity",
        "tool-activity",
        "tool-activity",
        "validation-repair",
        "validation-repair",
      ]);
      expect(sessions).toHaveLength(1);
      expect(result.review.report.summary).toBe("Repaired review");
      const request = JSON.parse(await readFile(evidence, "utf8"));
      const args = request.args;
      const prompt = request.prompt.message.content;
      expect(Number.parseInt(args[args.indexOf("--print-timeout") + 1], 10)).toBeLessThan(
        REVIEW_LIMIT_MS / 1_000,
      );
      expect(prompt).toContain("exploration limit");
      expect(prompt.match(/1: export const value = 1;/g)).toHaveLength(3);
      expect(prompt).toContain('"line":2},"matches":[]');
    },
    LONG_TEST_MS,
  );

  it(
    "never publishes an unfinished request loop as an empty review",
    async () => {
      const setup = await repository();
      const snapshot = await stagedSnapshot(setup.directory);
      await expect(run(setup, "endless", {}, { depth: "default", snapshot })).rejects.toThrow(
        "exploration limit",
      );
      await expect(run(setup, "endless")).rejects.toThrow("after 3 attempts");
    },
    LONG_TEST_MS,
  );

  it.runIf(ISOLATED)("keeps the user's customizations away from the CLI", async () => {
    const setup = await repository();
    const evidence = join(setup.root, "request.json");
    // The temporary directory is usually inside the profile on Windows.
    setTemporaryRoot(setup.home);
    await mkdir(join(setup.home, ".agents", "skills", "synthetic"), { recursive: true });
    await mkdir(join(setup.home, ".gemini", "config"), { recursive: true });
    await writeFile(join(setup.home, ".gemini", "config", "mcp_config.json"), "synthetic\n");
    await writeFile(join(setup.home, "AGENTS.md"), "synthetic instructions\n");
    await execa("git", ["init", "-q"], { cwd: setup.home });
    await run(setup, "success", { MOCK_AGY_EVIDENCE: evidence });
    const { home, repository: root, cwd } = JSON.parse(await readFile(evidence, "utf8"));
    // The CLI searches from its directory up to the root of the Git repository around it.
    expect(resolve(root)).toBe(dirname(cwd));
    expect(home).toBe(join(dirname(cwd), "home"));
    await expect(stat(dirname(cwd))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(setup.home)).toEqual([".agents", ".gemini", ".git", "AGENTS.md"]);
  });

  it.runIf(MACOS)(
    "keeps the macOS sign-in available and leaves the keychain in place",
    async () => {
      const setup = await repository();
      const evidence = join(setup.root, "request.json");
      const keychains = join(setup.home, "Library", "Keychains");
      await mkdir(keychains, { recursive: true });
      await writeFile(join(keychains, "login.keychain-db"), "synthetic keychain");
      await run(setup, "success", { MOCK_AGY_EVIDENCE: evidence });
      const request = JSON.parse(await readFile(evidence, "utf8"));
      expect(request.home).not.toBe(setup.home);
      expect(request.keychains).toEqual(["login.keychain-db"]);
      // Removing the temporary profile must not follow the link to the user's keychains.
      expect(await readFile(join(keychains, "login.keychain-db"), "utf8")).toBe(
        "synthetic keychain",
      );
    },
  );

  it.skipIf(ISOLATED)(
    "refuses global hooks, plugins, or MCP configuration without reading or changing it",
    async () => {
      const setup = await repository();
      const config = join(setup.home, ".gemini", "config");
      await mkdir(config, { recursive: true });
      const hooks = join(config, "hooks.json");
      await writeFile(hooks, "synthetic configuration\n");
      await expect(run(setup, "success")).rejects.toThrow("global customization");
      expect(await readFile(hooks, "utf8")).toBe("synthetic configuration\n");
    },
  );

  it.skipIf(ISOLATED)("refuses customizations loaded from global discovery manifests", async () => {
    const setup = await repository();
    const config = join(setup.home, ".gemini", "config");
    await mkdir(config, { recursive: true });
    await writeFile(join(config, "plugins.json"), "synthetic manifest\n");
    await expect(run(setup, "success")).rejects.toThrow("global customization");
  });

  it("refuses a temporary workspace inside the repository", async () => {
    const setup = await repository();
    setTemporaryRoot(setup.directory);
    await expect(run(setup, "success")).rejects.toThrow("outside the reviewed repository");
  });

  it("refuses a temporary workspace inside the original repository of a separate checkout", async () => {
    const original = await repository();
    const checkout = await repository();
    const snapshot = await stagedSnapshot(original.directory);
    setTemporaryRoot(original.directory);
    await expect(run(checkout, "success", {}, { snapshot })).rejects.toThrow(
      "outside the reviewed repository",
    );
  });

  it.runIf(ISOLATED).each(["parent-write", "boundary-move", "boundary-change", "profile-write"])(
    "refuses a %s that could let customizations in",
    async (mode) => {
      const setup = await repository();
      await expect(run(setup, mode)).rejects.toThrow("temporary workspace changed");
    },
  );

  it.skipIf(ISOLATED)("refuses a temporary workspace under inherited instructions", async () => {
    const setup = await repository();
    const otherCheckout = join(setup.root, "original");
    await mkdir(otherCheckout);
    await writeFile(join(otherCheckout, ".git"), "gitdir: linked-checkout\n");
    setTemporaryRoot(otherCheckout);
    await expect(run(setup, "success")).rejects.toThrow("outside any Git worktree");
    setTemporaryRoot(setup.root);
    await writeFile(join(setup.root, "AGENTS.md"), "synthetic instructions\n");
    await expect(run(setup, "success")).rejects.toThrow("inherited customizations");
  });

  it.each([
    ["signed-out", "signed out"],
    ["old-cli", "1.5.28"],
    ["login-failed", "login status"],
    ["wrong-agent", "unrecognized stream event"],
    ["login-write", "temporary workspace changed"],
    ["catalog-write", "temporary workspace changed"],
    ["turn-write", "temporary workspace changed"],
    ["retry-write", "temporary workspace changed"],
    ["agent-write", "temporary workspace changed"],
    ["catalog-failed", "model discovery failed"],
    ["catalog-malformed", "unrecognized model catalog"],
    ["wrong-model", "different model or workspace"],
    ["wrong-workspace", "ENOENT"],
    ["unsafe-permissions", "unrecognized stream event"],
    ["tool", "disallowed activity"],
    ["denied", "unrecognized stream event"],
    ["bad-json", "unrecognized stream event"],
    ["error-before-init", "did not complete"],
    ["failed-result", "did not complete"],
    ["missing-result", "did not complete"],
    ["nonzero", "did not complete"],
    ["after-result", "after its final result"],
    ["wrong-conversation", "conversation identity changed"],
    ["invalid", "after 3 attempts"],
  ])("fails closed for %s", async (mode, message) => {
    const setup = await repository();
    await expect(run(setup, mode)).rejects.toThrow(message);
  });

  it("repairs a full-sized user prompt without charging instructions or repairs against it", async () => {
    const setup = await repository();
    const evidence = join(setup.root, "request.json");
    const userPrompt = "Synthetic local context".padEnd(REVIEW_INPUT_LIMIT_CHARS, "x");
    await expect(
      run(setup, "signed-out", {}, { userPrompt: userPrompt + "x" }),
    ).rejects.toMatchObject({ kind: "input-too-large", actualChars: userPrompt.length + 1 });
    const result = await run(setup, "retry", { MOCK_AGY_EVIDENCE: evidence }, { userPrompt });
    expect(result.review.report.summary).toBe("Repaired review");
    const request = JSON.parse(await readFile(evidence, "utf8"));
    expect(request.prompt.message.content.startsWith(userPrompt)).toBe(true);
    expect(request.instructions).toContain(REVIEW_AGENT_NATIVE_JSON_PROMPT);
    expect(request.instructions).not.toContain("Previous review document:");
    expect(request.prompt.message.content).toContain("Previous review document:");
  });

  it.each(["sample.ts", ".git/diffowl/reviewers.yml", ".git/diffowl"])(
    "rejects changes to %s even when the process reports success",
    async (path) => {
      const setup = await repository();
      const target = join(setup.directory, path);
      await mkdir(dirname(target), { recursive: true });
      await expect(run(setup, "mutation", { MOCK_AGY_EVIDENCE: target })).rejects.toThrow(
        "Repository changed during Antigravity review",
      );
    },
  );

  it("checks existing ignored files before and after a successful review", async () => {
    const setup = await repository();
    const ignored = join(setup.directory, "ignored.ts");
    await writeFile(join(setup.directory, ".gitignore"), "ignored.ts\n");
    await writeFile(ignored, "original\n");

    await expect(run(setup, "success")).resolves.toMatchObject({
      review: { report: { summary: "Synthetic review" } },
    });
    await expect(run(setup, "mutation", { MOCK_AGY_EVIDENCE: ignored })).rejects.toThrow(
      "Repository changed during Antigravity review: ignored.ts.",
    );
    expect(await readFile(ignored, "utf8")).toBe("changed\n");
  });

  it(
    "allows a successful final repository check to use the review deadline",
    async () => {
      const setup = await repository();
      // Longer than the fixed 5 second cleanup allowance.
      duringFinalCheck(() => delay(5_250));
      await expect(run(setup, "success")).resolves.toMatchObject({
        review: { report: { summary: "Synthetic review" } },
      });
    },
    LONG_TEST_MS,
  );

  it("allows a successful final repository check to finish just after the review deadline", async () => {
    const setup = await repository();
    const limits = holdTimeLimits();
    duringFinalCheck(() => limits.expire(REVIEW_LIMIT_MS));
    await expect(run(setup, "success")).resolves.toMatchObject({
      review: { report: { summary: "Synthetic review" } },
    });
  });

  it("reports cancellation during the final repository check after the review deadline", async () => {
    const setup = await repository();
    const controller = new AbortController();
    const limits = holdTimeLimits();
    duringFinalCheck(async () => {
      await limits.expire(REVIEW_LIMIT_MS);
      controller.abort();
    });
    await expect(run(setup, "success", {}, { signal: controller.signal })).rejects.toBeInstanceOf(
      ReviewCancelledError,
    );
  });

  it("checks for changes when cancelled during the final snapshot", async () => {
    const setup = await repository();
    const controller = new AbortController();
    const capture = repositoryGuard.captureRepositoryState;
    let snapshots = 0;
    const spy = vi
      .spyOn(repositoryGuard, "captureRepositoryState")
      .mockImplementation(async (...args) => {
        if (++snapshots === 2) {
          controller.abort();
          await writeFile(join(setup.directory, "sample.ts"), "changed\n");
        }
        return capture(...args);
      });
    try {
      await expect(run(setup, "success", {}, { signal: controller.signal })).rejects.toMatchObject({
        message: "Repository changed during Antigravity review: sample.ts.",
        cause: expect.any(ReviewCancelledError),
      });
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["cancel", "timeout"] as const)(
    "reports the changed path as the primary error after %s",
    async (termination) => {
      const setup = await repository();
      const path = join(setup.directory, "sample.ts");
      const controller = new AbortController();
      const limits = holdTimeLimits();
      const pending = run(
        setup,
        "mutation-hang",
        { MOCK_AGY_EVIDENCE: path },
        { signal: controller.signal },
      );
      const outcome = pending.catch((error: Error) => error);
      try {
        await waitDuring(
          pending,
          async () => (await readFile(path, "utf8")) === "changed\n" || undefined,
        );
        if (termination === "cancel") controller.abort();
        else await limits.expire(REVIEW_LIMIT_MS);
        const error = await outcome;
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({
          message: "Repository changed during Antigravity review: sample.ts.",
          cause: expect.any(termination === "cancel" ? ReviewCancelledError : ReviewTimeoutError),
        });
      } finally {
        controller.abort();
        await outcome;
      }
    },
  );

  it("honors cancellation before starting and while the CLI is active", async () => {
    useWindowsJob();
    const setup = await repository();
    await expect(run(setup, "success", {}, { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(
      ReviewCancelledError,
    );
    const controller = new AbortController();
    const evidence = join(setup.root, "request.json");
    const pending = run(
      setup,
      "hang",
      { MOCK_AGY_EVIDENCE: evidence },
      { signal: controller.signal },
    );
    try {
      const request = await waitDuring(pending, async () =>
        JSON.parse(await readFile(evidence, "utf8")),
      );
      controller.abort();
      await expect(pending).rejects.toBeInstanceOf(ReviewCancelledError);
      expect(() => process.kill(request.pid, 0)).toThrow();
    } finally {
      controller.abort();
      await pending.catch(() => undefined);
    }
  });

  it.each(["tool", "hang"])(
    "reports failed process cleanup along with why a %s review stopped",
    async (mode) => {
      const setup = await repository();
      const controller = new AbortController();
      const spy = failProcessCleanup();
      const options: Parameters<typeof run>[3] = { signal: controller.signal };
      if (mode === "hang") options.onProgress = () => controller.abort();
      try {
        const error = await run(setup, mode, {}, options).catch((cause: Error) => cause);
        expect(error).not.toBeInstanceOf(ReviewCancelledError);
        expect(error).toMatchObject({
          message: expect.stringMatching(
            /(disallowed activity|cancelled).*synthetic cleanup failure/,
          ),
        });
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("reports failed process cleanup along with a changed repository", async () => {
    const setup = await repository();
    const spy = failProcessCleanup();
    const remove = vi
      .spyOn(runtime, "removeAntigravityWorkspace")
      .mockRejectedValue(new Error("synthetic removal failure."));
    try {
      await expect(
        run(setup, "mutation", { MOCK_AGY_EVIDENCE: join(setup.directory, "sample.ts") }),
      ).rejects.toThrow(
        /sample\.ts\. Cleanup failed: synthetic cleanup failure\. synthetic removal failure\./,
      );
    } finally {
      remove.mockRestore();
      spy.mockRestore();
    }
  });

  it("keeps a failed process cleanup when the review is cancelled during workspace removal", async () => {
    const setup = await repository();
    const controller = new AbortController();
    const stop = failProcessCleanup();
    const remove = vi
      .spyOn(runtime, "removeAntigravityWorkspace")
      .mockImplementation(async () => controller.abort());
    try {
      await expect(run(setup, "success", {}, { signal: controller.signal })).rejects.toMatchObject({
        message: expect.stringContaining("synthetic cleanup failure"),
      });
    } finally {
      stop.mockRestore();
      remove.mockRestore();
    }
  });

  it("reports a workspace that cannot be removed along with why the review stopped", async () => {
    const setup = await repository();
    const cleanup = new Error("synthetic removal failure");
    const spy = vi.spyOn(runtime, "removeAntigravityWorkspace").mockRejectedValue(cleanup);
    const controller = new AbortController();
    try {
      await expect(run(setup, "signed-out")).rejects.toMatchObject({
        message: expect.stringMatching(/signed out.* Cleanup failed: synthetic removal failure/),
        cleanupMessage: cleanup.message,
      });
      await expect(
        run(setup, "hang", {}, { signal: controller.signal, onProgress: () => controller.abort() }),
      ).rejects.toMatchObject({
        message: "Review cancelled by user. Cleanup failed: synthetic removal failure",
      });
      await expect(run(setup, "success")).rejects.toMatchObject({ message: cleanup.message });
    } finally {
      spy.mockRestore();
    }
  });

  it("bounds all setup and review attempts with one timeout", async () => {
    const setup = await repository();
    const limits = holdTimeLimits();
    const onProgress = () => void limits.expire(REVIEW_LIMIT_MS);
    await expect(run(setup, "hang", {}, { onProgress })).rejects.toBeInstanceOf(ReviewTimeoutError);
  });

  it("stops a descendant left behind by the CLI", async () => {
    useWindowsJob();
    const setup = await repository();
    const evidence = join(setup.root, "pid");
    try {
      await expect(run(setup, "descendant", { MOCK_AGY_EVIDENCE: evidence })).rejects.toThrow(
        "descendants",
      );
      const pid = Number(await readFile(evidence, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      const pid = Number(await readFile(evidence, "utf8").catch(() => "0"));
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already stopped */
        }
      }
    }
  });
});

async function repository() {
  const root = await mkdtemp(join(temporaryRoot, "diffowl-agy-test-"));
  roots.push(root);
  // Some tests make the removal of a workspace fail.
  setTemporaryRoot(root);
  const directory = join(root, "repo");
  const home = join(root, "home");
  await mkdir(directory);
  await mkdir(home);
  await execa("git", ["init", "-q"], { cwd: directory });
  await writeFile(join(directory, "sample.ts"), "export const value = 1;\n");
  await execa("git", ["add", "sample.ts"], { cwd: directory });
  return { root, directory, home };
}

function setTemporaryRoot(directory: string): void {
  vi.stubEnv("TMPDIR", directory);
  vi.stubEnv("TMP", directory);
  vi.stubEnv("TEMP", directory);
}

function run(
  setup: Awaited<ReturnType<typeof repository>>,
  mode: string,
  env: NodeJS.ProcessEnv = {},
  options: {
    model?: string;
    reasoningVariant?: string;
    depth?: ReviewOptions["depth"];
    userPrompt?: string;
    onProgress?: ReviewOptions["onProgress"];
    onTelemetry?: ReviewExecutorOptions["onTelemetry"];
    snapshot?: LoadedReviewSnapshot;
    signal?: AbortSignal;
  } = {},
) {
  const { MOCK_AGY_EVIDENCE: evidence, ...overrides } = env;
  const review: ReviewOptions = {
    target: options.snapshot?.target ?? { kind: "staged" },
    directory: setup.directory,
    config: { ...DiffOwlConfigSchema.parse({}), timeout: REVIEW_LIMIT_MS / 1_000 },
    depth: options.depth ?? "shallow",
    localContext: "Synthetic local context",
  };
  if (options.onProgress) review.onProgress = options.onProgress;
  if (options.signal !== undefined) review.signal = options.signal;
  if (options.userPrompt !== undefined) review.userPrompt = options.userPrompt;
  return createAntigravityReviewExecutor({
    model: options.model ?? "gemini-4-neon-high",
    reasoningVariant: options.reasoningVariant,
    command: {
      executable: process.execPath,
      prefixArgs: [
        fixture,
        "--mock-mode",
        mode,
        ...(evidence ? ["--mock-evidence", evidence] : []),
      ],
      env: { HOME: setup.home, USERPROFILE: setup.home, ...overrides },
    },
  }).execute({
    review,
    ...(options.snapshot && { snapshot: options.snapshot }),
    ...(options.onTelemetry && { onTelemetry: options.onTelemetry }),
  });
}
