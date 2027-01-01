import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  writeFile,
  rm,
  realpath,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureDiffOwlDir,
  getProjectRoot,
  loadConfig,
  loadConfigWithDiagnostics,
  saveConfig,
} from "./config.js";
import { reviewPolicySha256 } from "./review/coverage.js";

const originalCwd = process.cwd();
let tempDirs: string[] = [];

afterEach(async () => {
  process.chdir(originalCwd);
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs = [];
});

describe("config", () => {
  it.each([
    [
      "failed_execution_days",
      0,
      { hook_log_kb: 1024, failed_execution_days: 0, failed_execution_limit: 200 },
    ],
    [
      "failed_execution_limit",
      7,
      { hook_log_kb: 1024, failed_execution_days: 14, failed_execution_limit: 7 },
    ],
    [
      "failed_execution_limit",
      0,
      { hook_log_kb: 1024, failed_execution_days: 14, failed_execution_limit: 0 },
    ],
  ])("deep-merges retention.%s = %s", async (key, value, expected) => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-retention-config-"));
    tempDirs.push(root);
    process.chdir(root);
    await writeFile(join(root, ".diffowl.yml"), `retention:\n  ${key}: ${value}\n`);
    const config = await loadConfig();
    expect(config.retention).toEqual(expected);
    await saveConfig(config);
    expect((await loadConfig()).retention).toEqual(expected);
  });

  it.each(["failed_execution_days", "failed_execution_limit"])(
    "rejects negative and fractional retention.%s",
    async (key) => {
      const root = await mkdtemp(join(tmpdir(), "diffowl-retention-config-"));
      tempDirs.push(root);
      process.chdir(root);
      for (const value of [-1, 1.5]) {
        await writeFile(join(root, ".diffowl.yml"), `retention:\n  ${key}: ${value}\n`);
        await expect(loadConfig()).rejects.toThrow(`retention.${key}`);
      }
    },
  );

  it("adds ignore rules to its own directory only, and keeps rules already there", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-ignore-"));
    tempDirs.push(root);
    const state = join(root, ".diffowl");
    const ignore = join(state, ".gitignore");

    // A directory that an older version created gets the rule too.
    await mkdir(state);
    await ensureDiffOwlDir(state);
    expect(await readFile(ignore, "utf8")).toBe("*\n");

    await writeFile(ignore, "!state.db\n");
    await ensureDiffOwlDir(state);
    expect(await readFile(ignore, "utf8")).toBe("!state.db\n");

    await ensureDiffOwlDir(root);
    expect(await readdir(root)).toEqual([".diffowl"]);
  });

  it.skipIf(process.platform === "win32")(
    "adds no ignore rules to a directory that .diffowl links to",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "diffowl-ignore-link-"));
      tempDirs.push(root);
      await mkdir(join(root, "target"));
      await symlink("target", join(root, ".diffowl"));
      await ensureDiffOwlDir(join(root, ".diffowl"));
      expect(await readdir(join(root, "target"))).toEqual([]);
    },
  );

  it("returns the directory containing the discovered config as the project root", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    const child = join(root, "packages", "app");
    await mkdir(child, { recursive: true });
    await writeFile(join(root, ".diffowl.yml"), "model: provider/model\n", "utf-8");
    process.chdir(child);

    expect(await realpath(getProjectRoot())).toBe(await realpath(root));
  });

  it.each([
    { layout: "a linked worktree", gitEntry: "file" },
    { layout: "a separate repository", gitEntry: "directory" },
  ])("does not use the enclosing checkout's config from $layout", async ({ gitEntry }) => {
    const outer = await realpath(await mkdtemp(join(tmpdir(), "diffowl-config-")));
    tempDirs.push(outer);
    await writeFile(join(outer, ".diffowl.yml"), "timeout: 42\n", "utf-8");
    const inner = join(outer, "worktrees", "inner");
    const packageDir = join(inner, "packages", "api");
    await mkdir(join(packageDir, "src"), { recursive: true });
    if (gitEntry === "file") {
      await writeFile(join(inner, ".git"), "gitdir: elsewhere\n", "utf-8");
    } else {
      await mkdir(join(inner, ".git"));
    }

    // Without a config of its own, the repository root is the project root, from any subfolder.
    for (const directory of [inner, join(packageDir, "src")]) {
      process.chdir(directory);
      expect(getProjectRoot()).toBe(inner);
      expect((await loadConfig()).timeout).toBe(300);
    }

    // Inside the repository, the nearest config still wins, up to and including its root.
    await writeFile(join(inner, ".diffowl.yml"), "", "utf-8");
    expect(getProjectRoot()).toBe(inner);
    await writeFile(join(packageDir, ".diffowl.yml"), "", "utf-8");
    expect(getProjectRoot()).toBe(packageDir);
  });

  it("saves back to the discovered parent config", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    const child = join(root, "packages", "app");
    await mkdir(child, { recursive: true });

    const parentConfig = join(root, ".diffowl.yml");
    await writeFile(
      parentConfig,
      [
        "model: provider/original",
        "server:",
        "  port: 4096",
        "  auto_start: true",
        "context:",
        "  depth: default",
        "min_confidence: low",
        "include:",
        "  - '**/*'",
        "exclude: []",
        "rules: []",
      ].join("\n"),
      "utf-8",
    );

    process.chdir(child);

    const config = await loadConfig();
    config.min_confidence = "high";
    const savedPath = await saveConfig(config);

    expect(await realpath(savedPath)).toBe(await realpath(parentConfig));
    expect(await readFile(parentConfig, "utf-8")).not.toContain("model:");
  });

  it("does not expose or save legacy runtime selection as project config", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(
      join(root, ".diffowl.yml"),
      ["model: provider/legacy", "reasoning:", "  effort: provider-native"].join("\n"),
      "utf8",
    );
    process.chdir(root);
    const loaded = await loadConfigWithDiagnostics();
    const { config } = loaded;

    const savedPath = await saveConfig(config);
    const saved = await readFile(savedPath, "utf-8");

    expect(config).not.toHaveProperty("model");
    expect(config).not.toHaveProperty("reasoning");
    expect(loaded.diagnostics).toEqual([
      { kind: "legacy-reasoning", effort: "provider-native" },
      { kind: "legacy-model", model: "provider/legacy" },
    ]);
    expect(saved).not.toContain("model:");
    expect(saved).not.toContain("reasoning:");
  });

  it("defaults missing optional fields", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(join(root, ".diffowl.yml"), "model: provider/model\n", "utf-8");
    process.chdir(root);

    const config = await loadConfig();

    expect(config.server.port).toBe(4096);
    expect(config.min_confidence).toBe("medium");
    expect(config.context.depth).toBe("default");
    expect(config).not.toHaveProperty("reasoning");
    expect(config.retention).toEqual({
      hook_log_kb: 1024,
      failed_execution_days: 14,
      failed_execution_limit: 200,
    });
    expect(config.gate).toEqual({ fail_on_findings: false });
    expect(config.skip_doc_only).toBe(false);
    expect(config.verbose).toBe(false);
  });

  it("reviews test files when the exclude list is the one DiffOwl used to write", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    process.chdir(root);
    const defaults = await loadConfig();
    expect(defaults.exclude).not.toContain("**/*.test.*");
    const generated = ["**/*.test.*", "**/*.spec.*", ...defaults.exclude];
    const load = async (exclude: string[]) => {
      await writeFile(join(root, ".diffowl.yml"), JSON.stringify({ exclude }));
      return loadConfigWithDiagnostics();
    };

    const upgraded = await load(generated);
    expect(upgraded.diagnostics).toEqual([{ kind: "generated-test-excludes" }]);
    // The same policy hash as the defaults, so dropping the old list is not a policy change.
    expect(reviewPolicySha256(upgraded.config, "default")).toBe(
      reviewPolicySha256(defaults, "default"),
    );
    upgraded.config.exclude.push("mutated");
    expect((await load(generated)).config.exclude).toEqual(defaults.exclude);

    for (const chosen of [
      [...defaults.exclude, "**/*.test.*", "**/*.spec.*"],
      [...generated, "**/generated/**"],
      ["**/*.test.*"],
    ]) {
      expect(await load(chosen)).toMatchObject({ config: { exclude: chosen }, diagnostics: [] });
    }
  });

  it("returns independent nested defaults when no config file exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    process.chdir(root);

    const first = await loadConfig();
    first.server.port = 1234;
    first.context.depth = "shallow";
    first.include.push("src/**");

    const second = await loadConfig();

    expect(second.server.port).toBe(4096);
    expect(second.context.depth).toBe("default");
    expect(second.gate.fail_on_findings).toBe(false);
    expect(second.include).toEqual(["**/*"]);
  });

  it("loads arbitrary trimmed reasoning values and reports explicit legacy usage", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(
      join(root, ".diffowl.yml"),
      ["model: provider/model", "reasoning:", "  effort: '  provider-native  '"].join("\n"),
      "utf-8",
    );
    process.chdir(root);

    await expect(loadConfig()).resolves.not.toHaveProperty("reasoning");
    await expect(loadConfigWithDiagnostics()).resolves.toMatchObject({
      diagnostics: [
        { kind: "legacy-reasoning", effort: "provider-native" },
        { kind: "legacy-model", model: "provider/model" },
      ],
    });
  });

  it("does not report legacy reasoning when the block has no effort", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(join(root, ".diffowl.yml"), "reasoning: {}\n", "utf-8");
    process.chdir(root);

    await expect(loadConfigWithDiagnostics()).resolves.toMatchObject({
      diagnostics: [],
    });
  });

  it("loads boolean review output settings when set", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(
      join(root, ".diffowl.yml"),
      ["model: provider/model", "skip_doc_only: true", "verbose: true"].join("\n"),
      "utf-8",
    );
    process.chdir(root);

    const config = await loadConfig();
    expect(config.skip_doc_only).toBe(true);
    expect(config.verbose).toBe(true);
  });

  it("loads an enabled review gate", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(
      join(root, ".diffowl.yml"),
      ["model: provider/model", "gate:", "  fail_on_findings: true"].join("\n"),
      "utf-8",
    );
    process.chdir(root);

    expect((await loadConfig()).gate.fail_on_findings).toBe(true);
  });

  it("loads valid context depth", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(
      join(root, ".diffowl.yml"),
      ["model: provider/model", "context:", "  depth: shallow"].join("\n"),
      "utf-8",
    );
    process.chdir(root);

    expect((await loadConfig()).context.depth).toBe("shallow");
  });

  it("loads review focus and path-scoped rules", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(
      join(root, ".diffowl.yml"),
      [
        "focus: [security, accessibility]",
        "rules:",
        "  - Flag hardcoded secrets.",
        "  - paths: ['src/components/**']",
        "    rules: ['Check ARIA labels.']",
      ].join("\n"),
      "utf-8",
    );
    process.chdir(root);

    const config = await loadConfig();
    expect(config.focus).toEqual(["security", "accessibility"]);
    expect(config.rules).toEqual([
      "Flag hardcoded secrets.",
      { paths: ["src/components/**"], rules: ["Check ARIA labels."] },
    ]);
    await saveConfig(config);
    expect(await loadConfig()).toEqual(config);
  });

  it("defaults review focus to none", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    process.chdir(root);

    expect((await loadConfig()).focus).toEqual([]);
  });

  it.each([
    ["focus.0", "focus: [style]"],
    ["focus", "focus: [security, security]"],
    ["rules.0.paths", "rules:\n  - paths: []\n    rules: ['Check it.']"],
    ["rules.0.rules", "rules:\n  - paths: ['src/**']\n    rules: []"],
    ["rules.0", "rules:\n  - paths: ['src/**']\n    rules: ['Check it.']\n    severity: high"],
  ])("rejects invalid %s", async (field, yaml) => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(join(root, ".diffowl.yml"), yaml, "utf-8");
    process.chdir(root);

    await expect(loadConfig()).rejects.toThrow(field);
  });

  it("fails fast for empty explicit values", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(
      join(root, ".diffowl.yml"),
      "model: provider/model\nreasoning:\n  effort: ''\n",
      "utf-8",
    );
    process.chdir(root);

    await expect(loadConfig()).rejects.toThrow("reasoning.effort");
  });

  it("fails fast for malformed nested config", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(
      join(root, ".diffowl.yml"),
      "model: provider/model\ncontext: default\n",
      "utf-8",
    );
    process.chdir(root);

    await expect(loadConfig()).rejects.toThrow("context");
  });

  it.each([
    ["server.port", ["model: provider/model", "server:", "  port: 70000"].join("\n")],
    ["include", ["model: provider/model", "include: '**/*'"].join("\n")],
  ])("fails fast for invalid %s", async (field, yaml) => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(join(root, ".diffowl.yml"), yaml, "utf-8");
    process.chdir(root);

    await expect(loadConfig()).rejects.toThrow(field);
  });

  it("loads hook log retention and rejects removed review limits", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    const configPath = join(root, ".diffowl.yml");
    await writeFile(
      configPath,
      ["model: provider/model", "retention:", "  reviews: 12", "  hook_log_kb: 256"].join("\n"),
      "utf-8",
    );
    process.chdir(root);

    await expect(loadConfig()).rejects.toThrow('retention: Unrecognized key: "reviews"');

    await writeFile(
      configPath,
      ["model: provider/model", "retention:", "  hook_log_kb: 256"].join("\n"),
      "utf-8",
    );
    expect((await loadConfig()).retention).toEqual({
      hook_log_kb: 256,
      failed_execution_days: 14,
      failed_execution_limit: 200,
    });

    await writeFile(
      configPath,
      ["model: provider/model", "retention:", "  hook_log_kb: -1"].join("\n"),
      "utf-8",
    );
    await expect(loadConfig()).rejects.toThrow("retention.hook_log_kb");
  });

  it("fails fast for unknown config keys", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(
      join(root, ".diffowl.yml"),
      "model: provider/model\nunexpected: true\n",
      "utf-8",
    );
    process.chdir(root);

    await expect(loadConfig()).rejects.toThrow("unexpected");
  });

  it("fails fast for invalid model format", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(join(root, ".diffowl.yml"), "model: missing-provider-separator\n", "utf-8");
    process.chdir(root);

    await expect(loadConfig()).rejects.toThrow("model");
  });

  it("reports malformed yaml instead of silently using defaults", async () => {
    const root = await mkdtemp(join(tmpdir(), "diffowl-config-"));
    tempDirs.push(root);
    await writeFile(join(root, ".diffowl.yml"), "model: [broken", "utf-8");
    process.chdir(root);

    await expect(loadConfig()).rejects.toThrow("Failed to load");
  });
});
