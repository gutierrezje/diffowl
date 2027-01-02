import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetSharedDiffOwlDirForTests } from "./git/state-root.js";
import {
  loadPublishPreferences,
  loadReviewPreferences,
  resetReviewBackendModel,
  resetReviewBackendPreference,
  resetReviewBackendReasoning,
  savePublishPreferences,
  saveReviewBackendModel,
  saveReviewBackendPreference,
  saveReviewBackendReasoning,
  saveReviewers,
} from "./review-preference.js";

const originalCwd = process.cwd();
const tempDirs: string[] = [];
const identity = ["-c", "user.name=DiffOwl Test", "-c", "user.email=test@example.test"];

afterEach(async () => {
  vi.unstubAllEnvs();
  process.chdir(originalCwd);
  resetSharedDiffOwlDirForTests();
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.length = 0;
});

describe("review preferences", () => {
  it("moves the files DiffOwl 0.6 wrote into Git's directory and keeps every choice", async () => {
    const repo = await createRepo("diffowl-review-preference-import-");
    const local = join(repo, ".diffowl/preferences.yml");
    const reviewers = join(repo, ".git/diffowl/reviewers.yml");
    await writeFile(
      local,
      "backend: codex\nmodels:\n  - backend: codex\n    model: gpt-5.4\n    reasoning:\n      variant: high\n",
    );
    await mkdir(dirname(reviewers));
    await writeFile(
      reviewers,
      "- backend: codex\n  model: sol\n- backend: claude\n  model: opus\n",
    );
    process.chdir(repo);
    const expected = {
      selectedBackend: "codex",
      models: [{ backend: "codex", model: "gpt-5.4", reasoning: { variant: "high" } }],
      reviewers: [
        { backend: "codex", model: "sol" },
        { backend: "claude", model: "opus" },
      ],
    };

    // Concurrent hook and terminal reviews can both be the first to load after an upgrade.
    await expect(Promise.all([loadReviewPreferences(), loadReviewPreferences()])).resolves.toEqual([
      expected,
      expected,
    ]);

    await expect(loadReviewPreferences()).resolves.toEqual(expected);
    expect(existsSync(local)).toBe(false);
    expect(existsSync(reviewers)).toBe(false);
  });

  it("keeps publishing choices apart from review choices", async () => {
    const repo = await createRepo("diffowl-publish-preference-");
    process.chdir(repo);
    await expect(loadPublishPreferences()).resolves.toEqual({
      auto: false,
      includeFindings: false,
    });

    await savePublishPreferences({ auto: true });
    await savePublishPreferences({ includeFindings: true });
    await saveReviewBackendPreference("codex");
    await resetReviewBackendPreference();
    await expect(loadPublishPreferences()).resolves.toEqual({ auto: true, includeFindings: true });

    // Some builds from before 0.7.0's release reject a file with this section, so turning both off removes it.
    await savePublishPreferences({ auto: false, includeFindings: false });
    await expect(
      readFile(join(repo, ".git/diffowl/preferences.yml"), "utf8"),
    ).resolves.not.toContain("publish");
  });

  it("still loads review choices when the publishing section is invalid", async () => {
    const repo = await createRepo("diffowl-publish-preference-invalid-");
    process.chdir(repo);
    await saveReviewBackendPreference("codex");
    const path = join(repo, ".git/diffowl/preferences.yml");
    await writeFile(path, `${await readFile(path, "utf8")}publish:\n  auto: sometimes\n`);
    await expect(loadReviewPreferences()).resolves.toMatchObject({ selectedBackend: "codex" });
    await expect(loadPublishPreferences()).resolves.toMatchObject({ auto: false });
  });

  it("imports a model-only file as an explicit OpenCode selection", async () => {
    const repo = await createRepo("diffowl-review-preference-model-only-");
    await writeFile(join(repo, ".diffowl/preferences.yml"), "model: provider/legacy\n");
    process.chdir(repo);

    await saveReviewBackendModel("codex", "gpt-5.4");

    await expect(loadReviewPreferences()).resolves.toEqual({
      selectedBackend: "opencode",
      models: [
        { backend: "opencode", model: "provider/legacy" },
        { backend: "codex", model: "gpt-5.4" },
      ],
      reviewers: [],
    });
  });

  it.each([".diffowl/preferences.yml", ".diffowl/Preferences.yml"])(
    "ignores %s when a branch tracks it, even from a linked worktree's hook",
    async (planted) => {
      const repo = await createRepo("diffowl-review-preference-planted-");
      const worktree = await addWorktree(repo);
      await writeFile(join(repo, planted), "model: planted/model\n");
      await execa("git", ["add", "--force", planted], { cwd: repo });
      process.chdir(worktree);
      // Git binds a linked worktree's hooks to that worktree, where the file is not tracked.
      vi.stubEnv("GIT_DIR", join(repo, ".git/worktrees", basename(worktree)));

      await expect(loadReviewPreferences()).resolves.toEqual({ models: [], reviewers: [] });
      await saveReviewBackendPreference("claude");
      await expect(loadReviewPreferences()).resolves.toMatchObject({ selectedBackend: "claude" });
      await expect(readFile(join(repo, planted), "utf8")).resolves.toBe("model: planted/model\n");
    },
  );

  it("keeps saved choices when a checkout writes and removes the earlier file", async () => {
    const repo = await createRepo("diffowl-review-preference-checkout-");
    process.chdir(repo);
    await saveReviewBackendPreference("claude");
    await saveReviewers([{ backend: "claude", model: "opus" }]);
    const saved = await loadReviewPreferences();
    const commit = async (...args: string[]) => {
      await execa("git", ["add", "--force", ...args], { cwd: repo });
      await execa("git", [...identity, "commit", "-m", "change"], { cwd: repo });
    };
    await commit(".diffowl.yml");
    await execa("git", ["checkout", "-b", "planted"], { cwd: repo });
    await writeFile(join(repo, ".diffowl/preferences.yml"), "backend: cursor\n");
    await commit(".diffowl/preferences.yml");

    await expect(loadReviewPreferences()).resolves.toEqual(saved);
    await execa("git", ["checkout", "main"], { cwd: repo });
    await expect(loadReviewPreferences()).resolves.toEqual(saved);
  });

  it("leaves another repository's file alone when .diffowl links to it", async () => {
    const other = await createRepo("diffowl-review-preference-link-target-");
    const theirs = join(other, ".diffowl/preferences.yml");
    await writeFile(theirs, "model: other/model\n");
    const repo = await createRepo("diffowl-review-preference-link-");
    await rm(join(repo, ".diffowl"), { recursive: true });
    await symlink(join(other, ".diffowl"), join(repo, ".diffowl"), "junction");
    process.chdir(repo);

    await expect(loadReviewPreferences()).resolves.toEqual({ models: [], reviewers: [] });
    await expect(readFile(theirs, "utf8")).resolves.toBe("model: other/model\n");
  });

  it("reports a Git failure instead of saving where a working Git would not look", async () => {
    const repo = await createRepo("diffowl-review-preference-broken-git-");
    process.chdir(repo);
    await writeFile(join(repo, ".git/config"), "[broken\n");

    await expect(saveReviewBackendPreference("codex")).rejects.toThrow("bad config");
    expect(existsSync(join(repo, ".diffowl/preferences.yml"))).toBe(false);
  });

  it("does not bring back an earlier file after every choice is reset", async () => {
    const repo = await createRepo("diffowl-review-preference-reset-all-");
    process.chdir(repo);
    await saveReviewBackendModel("opencode", "provider/local");
    await writeFile(join(repo, ".diffowl/preferences.yml"), "model: provider/legacy\n");

    await resetReviewBackendModel("opencode");

    await expect(loadReviewPreferences()).resolves.toEqual({ models: [], reviewers: [] });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "still reads the earlier files when a sandbox makes Git's directory read-only",
    async () => {
      const repo = await createRepo("diffowl-review-preference-read-only-");
      const local = join(repo, ".diffowl/preferences.yml");
      await writeFile(local, "model: provider/legacy\n");
      process.chdir(repo);
      await chmod(join(repo, ".git"), 0o500);
      try {
        await expect(loadReviewPreferences()).resolves.toMatchObject({
          models: [{ backend: "opencode", model: "provider/legacy" }],
        });
        expect(existsSync(local)).toBe(true);
        await expect(saveReviewBackendPreference("codex")).rejects.toThrow();
      } finally {
        await chmod(join(repo, ".git"), 0o700);
      }
    },
  );

  it("keeps choices made before the project became a Git repository", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "diffowl-review-preference-no-git-")));
    tempDirs.push(root);
    await writeFile(join(root, ".diffowl.yml"), "rules: []\n");
    process.chdir(root);
    await saveReviewBackendPreference("codex");
    await saveReviewers([{ backend: "claude", model: "opus" }]);
    await execa("git", ["init"], { cwd: root });
    const { stdout: status } = await execa("git", ["status", "--porcelain"], { cwd: root });
    expect(status).toBe("?? .diffowl.yml");
    resetSharedDiffOwlDirForTests();

    await expect(loadReviewPreferences()).resolves.toEqual({
      selectedBackend: "codex",
      models: [],
      reviewers: [{ backend: "claude", model: "opus" }],
    });
    expect(existsSync(join(root, ".git/diffowl/preferences.yml"))).toBe(true);
  });

  it("changes manual choices and the reviewer list without touching each other", async () => {
    const repo = await createRepo("diffowl-review-preference-reviewers-");
    process.chdir(repo);
    await saveReviewBackendModel("codex", "gpt-5.4");
    const path = await saveReviewBackendPreference("codex");
    const manual = await readFile(path, "utf8");
    const reviewers = [
      { backend: "codex" as const, model: "sol" },
      { backend: "codex" as const, model: "luna" },
    ];

    await saveReviewers(reviewers);
    await resetReviewBackendPreference();
    await saveReviewBackendPreference("codex");
    await expect(loadReviewPreferences()).resolves.toMatchObject({ reviewers });
    await saveReviewers([]);

    await expect(readFile(path, "utf8")).resolves.toBe(manual);
  });

  it("stores discriminated model choices for both backends without overwriting either", async () => {
    const repo = await createRepo("diffowl-review-preference-both-");
    process.chdir(repo);

    await saveReviewBackendModel("opencode", "provider/local");
    await saveReviewBackendModel("codex", "gpt-5.4");
    const preferencePath = await saveReviewBackendPreference("codex");

    await expect(loadReviewPreferences()).resolves.toEqual({
      selectedBackend: "codex",
      models: [
        { backend: "opencode", model: "provider/local" },
        { backend: "codex", model: "gpt-5.4" },
      ],
      reviewers: [],
    });
    await expect(readFile(preferencePath, "utf8")).resolves.toBe(
      [
        "backend: codex",
        "models:",
        "  - backend: opencode",
        "    model: provider/local",
        "  - backend: codex",
        "    model: gpt-5.4",
        "",
      ].join("\n"),
    );
  });

  it("accepts Grok Build by name in an edited file and saves the ID older versions know", async () => {
    const repo = await createRepo("diffowl-review-preference-grok-build-");
    const path = join(repo, ".git/diffowl/preferences.yml");
    const edited = (backend: string) =>
      `backend: ${backend}\nmodels:\n  - backend: ${backend}\n    model: grok-4.7\nreviewers:\n  - backend: ${backend}\n    model: auto\n`;
    await mkdir(dirname(path), { recursive: true });
    process.chdir(repo);

    await writeFile(path, edited("cursor"));
    const earlier = await loadReviewPreferences();
    await writeFile(path, edited("grok-build"));
    await expect(loadReviewPreferences()).resolves.toEqual(earlier);

    await saveReviewBackendModel("codex", "gpt-5.4");
    const saved = await readFile(path, "utf8");
    expect(saved.match(/backend: cursor/g)).toHaveLength(3);
    expect(saved).not.toContain("grok-build");
  });

  it("rejects one backend listed under both of its names", async () => {
    const repo = await createRepo("diffowl-review-preference-both-names-");
    const path = join(repo, ".git/diffowl/preferences.yml");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      "models:\n  - backend: cursor\n    model: auto\n  - backend: grok-build\n    model: grok-4.7\n",
    );
    process.chdir(repo);

    await expect(loadReviewPreferences()).rejects.toThrow("duplicate grok-build model preference");
  });

  it("keeps a Claude model preference independent and in canonical backend order", async () => {
    const repo = await createRepo("diffowl-review-preference-claude-");
    process.chdir(repo);

    await saveReviewBackendModel("claude", "claude-sonnet-4-5-20250929");
    await saveReviewBackendModel("cursor", "composer-2.5");
    await saveReviewBackendModel("codex", "gpt-5.4");
    await saveReviewBackendModel("opencode", "provider/local");
    await saveReviewBackendPreference("claude");

    await expect(loadReviewPreferences()).resolves.toEqual({
      selectedBackend: "claude",
      models: [
        { backend: "opencode", model: "provider/local" },
        { backend: "codex", model: "gpt-5.4" },
        { backend: "cursor", model: "composer-2.5" },
        { backend: "claude", model: "claude-sonnet-4-5-20250929" },
      ],
      reviewers: [],
    });
  });

  it("resets the explicit backend to the OpenCode default without deleting saved models", async () => {
    const repo = await createRepo("diffowl-review-preference-reset-");
    process.chdir(repo);
    await saveReviewBackendModel("opencode", "provider/local");
    await saveReviewBackendModel("codex", "gpt-5.4");
    await saveReviewBackendPreference("codex");

    await resetReviewBackendPreference();

    await expect(loadReviewPreferences()).resolves.toEqual({
      models: [
        { backend: "opencode", model: "provider/local" },
        { backend: "codex", model: "gpt-5.4" },
      ],
      reviewers: [],
    });
  });

  it("stores and resets an arbitrary reasoning variant on the selected backend model", async () => {
    const repo = await createRepo("diffowl-review-preference-reasoning-");
    process.chdir(repo);
    await saveReviewBackendModel("opencode", "provider/local");

    await saveReviewBackendReasoning("opencode", "thinking");

    await expect(loadReviewPreferences()).resolves.toEqual({
      models: [
        {
          backend: "opencode",
          model: "provider/local",
          reasoning: { variant: "thinking" },
        },
      ],
      reviewers: [],
    });
    await expect(readFile(join(repo, ".git/diffowl/preferences.yml"), "utf8")).resolves.toContain(
      "reasoning:\n      variant: thinking",
    );

    await resetReviewBackendReasoning("opencode");

    await expect(loadReviewPreferences()).resolves.toEqual({
      models: [{ backend: "opencode", model: "provider/local" }],
      reviewers: [],
    });
  });

  it("persists auto as an opaque backend-native reasoning variant", async () => {
    const repo = await createRepo("diffowl-review-preference-auto-");
    process.chdir(repo);
    await saveReviewBackendModel("opencode", "provider/local");

    await saveReviewBackendReasoning("opencode", "auto");

    await expect(loadReviewPreferences()).resolves.toMatchObject({
      models: [
        {
          backend: "opencode",
          model: "provider/local",
          reasoning: { variant: "auto" },
        },
      ],
    });
  });

  it("clears a backend reasoning override when its model changes", async () => {
    const repo = await createRepo("diffowl-review-preference-model-change-");
    process.chdir(repo);
    await saveReviewBackendModel("opencode", "provider/old");
    await saveReviewBackendReasoning("opencode", "thinking");

    await saveReviewBackendModel("opencode", "provider/new");

    await expect(loadReviewPreferences()).resolves.toEqual({
      models: [{ backend: "opencode", model: "provider/new" }],
      reviewers: [],
    });
  });

  it("preserves reasoning when the selected model is saved again unchanged", async () => {
    const repo = await createRepo("diffowl-review-preference-same-model-");
    process.chdir(repo);
    await saveReviewBackendModel("opencode", "provider/local");
    await saveReviewBackendReasoning("opencode", "thinking");

    await saveReviewBackendModel("opencode", "provider/local");

    await expect(loadReviewPreferences()).resolves.toMatchObject({
      models: [
        {
          backend: "opencode",
          model: "provider/local",
          reasoning: { variant: "thinking" },
        },
      ],
    });
  });

  it("shares backend and model preferences between linked worktrees", async () => {
    const repo = await createRepo("diffowl-review-preference-worktree-");
    const worktree = await addWorktree(repo);

    process.chdir(worktree);
    await saveReviewBackendModel("codex", "gpt-5.4");
    await saveReviewBackendPreference("codex");
    resetSharedDiffOwlDirForTests();
    process.chdir(repo);

    await expect(loadReviewPreferences()).resolves.toEqual({
      selectedBackend: "codex",
      models: [{ backend: "codex", model: "gpt-5.4" }],
      reviewers: [],
    });
    await expect(readFile(join(repo, ".git/diffowl/preferences.yml"), "utf8")).resolves.toContain(
      "backend: codex",
    );
  });

  it("rejects unknown keys and duplicate backend model selections", async () => {
    const repo = await createRepo("diffowl-review-preference-strict-");
    process.chdir(repo);
    await mkdir(join(repo, ".git/diffowl"));
    await writeFile(
      join(repo, ".git/diffowl/preferences.yml"),
      "model: provider/local\nunknown: true\n",
      "utf8",
    );
    await expect(loadReviewPreferences()).rejects.toThrow("Unrecognized key");

    await writeFile(
      join(repo, ".git/diffowl/preferences.yml"),
      [
        "models:",
        "  - backend: codex",
        "    model: gpt-5.4",
        "  - backend: codex",
        "    model: gpt-5.4-mini",
        "",
      ].join("\n"),
      "utf8",
    );
    await expect(loadReviewPreferences()).rejects.toThrow("duplicate codex model preference");
  });
});

async function createRepo(prefix: string): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(repo);
  await execa("git", ["init", "--initial-branch=main"], { cwd: repo });
  await writeFile(join(repo, ".diffowl.yml"), "rules: []\n", "utf8");
  await mkdir(join(repo, ".diffowl"), { recursive: true });
  return repo;
}

async function addWorktree(repo: string): Promise<string> {
  await execa("git", ["add", ".diffowl.yml"], { cwd: repo });
  await execa("git", [...identity, "commit", "-m", "init"], { cwd: repo });
  const worktree = join(dirname(repo), `${basename(repo)}-worktree`);
  tempDirs.push(worktree);
  await execa("git", ["worktree", "add", "--detach", worktree, "HEAD"], { cwd: repo });
  return worktree;
}
