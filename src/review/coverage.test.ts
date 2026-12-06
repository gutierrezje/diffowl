import { createHash } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiffOwlConfigSchema } from "../config.js";
import { removeTempDir } from "../test/helpers.js";
import { blockingContextDegradations, readReviewCheckout, reviewPolicySha256 } from "./coverage.js";

describe("reviewPolicySha256", () => {
  it("hashes version 5 without focus when focus is unset", () => {
    const config = DiffOwlConfigSchema.parse({ rules: ["Flag hardcoded secrets."] });
    const legacy = createHash("sha256")
      .update(
        JSON.stringify({
          version: 5,
          depth: "default",
          include: config.include,
          exclude: config.exclude,
          rules: config.rules,
          minConfidence: config.min_confidence,
          skipDocOnly: config.skip_doc_only,
        }),
      )
      .digest("hex");

    expect(reviewPolicySha256(config, "default")).toBe(legacy);
  });

  it("does not reuse version 3 checkpoints, which treated reference excerpts as required", () => {
    const config = DiffOwlConfigSchema.parse({});
    const version3 = createHash("sha256")
      .update(
        JSON.stringify({
          version: 3,
          depth: "default",
          include: config.include,
          exclude: config.exclude,
          rules: config.rules,
          minConfidence: config.min_confidence,
          skipDocOnly: config.skip_doc_only,
        }),
      )
      .digest("hex");

    expect(reviewPolicySha256(config, "default")).not.toBe(version3);
  });
});

describe("blockingContextDegradations", () => {
  it("accepts budget-omitted reference excerpts as supplemental", () => {
    expect(
      blockingContextDegradations([{ code: "render-reference-excerpt-omitted", count: 2 }]),
    ).toEqual([]);
  });

  it("changes with review focus and its order", () => {
    const none = reviewPolicySha256(DiffOwlConfigSchema.parse({}), "default");
    const securityFirst = reviewPolicySha256(
      DiffOwlConfigSchema.parse({ focus: ["security", "performance"] }),
      "default",
    );
    const performanceFirst = reviewPolicySha256(
      DiffOwlConfigSchema.parse({ focus: ["performance", "security"] }),
      "default",
    );

    expect(securityFirst).not.toBe(none);
    expect(securityFirst).not.toBe(performanceFirst);
  });

  it("changes with path-scoped rules", () => {
    const plain = reviewPolicySha256(
      DiffOwlConfigSchema.parse({ rules: ["Check ARIA labels."] }),
      "default",
    );
    const scoped = reviewPolicySha256(
      DiffOwlConfigSchema.parse({
        rules: [{ paths: ["src/components/**"], rules: ["Check ARIA labels."] }],
      }),
      "default",
    );

    expect(scoped).not.toBe(plain);
  });
});

describe("readReviewCheckout", () => {
  let root: string;
  const git = async (...args: string[]) =>
    (await execa("git", ["-c", "commit.gpgsign=false", ...args], { cwd: root })).stdout;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "diffowl-coverage-"));
    await git("init", "-b", "main");
    await git("config", "user.email", "test@example.com");
    await git("config", "user.name", "Coverage Test");
    await writeFile(join(root, "price.ts"), "export const price = 10;\n");
    await git("add", ".");
    await git("commit", "-m", "first");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await removeTempDir(root);
  });

  it("reads the checkout in the directory when the process is bound to another checkout", async () => {
    const first = await git("rev-parse", "HEAD");
    await writeFile(join(root, "price.ts"), "export const price = 11;\n");
    await git("commit", "-am", "second");
    const pinned = join(root, "..", `${basename(root)}-pinned`);
    await git("worktree", "add", "--detach", "--quiet", pinned, first);
    try {
      // What `git commit` exports to the hooks of a checkout whose Git directory is not `.git`.
      vi.stubEnv("GIT_DIR", join(root, ".git"));
      vi.stubEnv("GIT_WORK_TREE", root);
      vi.stubEnv("GIT_INDEX_FILE", join(root, ".git", "index"));

      expect(await readReviewCheckout(pinned, { disposable: true })).toEqual({
        head: first,
        status: "",
      });
    } finally {
      vi.unstubAllEnvs();
      await removeTempDir(pinned);
    }
  });

  it("fails instead of reading the bound checkout when the disposable one loses its Git entry", async () => {
    const head = await git("rev-parse", "HEAD");
    const pinned = join(root, "..", `${basename(root)}-pinned`);
    await git("worktree", "add", "--detach", "--quiet", pinned, head);
    await rm(join(pinned, ".git"));
    try {
      // The author's checkout is clean at the reviewed commit, so it would pass for the pinned one.
      vi.stubEnv("GIT_DIR", join(root, ".git"));
      vi.stubEnv("GIT_WORK_TREE", root);

      await expect(readReviewCheckout(pinned, { disposable: true })).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
      await removeTempDir(pinned);
    }
  });

  it("reads a work tree Git can only find through the process's bindings", async () => {
    const head = await git("rev-parse", "HEAD");
    const gitDir = join(root, "..", `${basename(root)}-git`);
    await rename(join(root, ".git"), gitDir);
    try {
      vi.stubEnv("GIT_DIR", gitDir);
      vi.stubEnv("GIT_WORK_TREE", root);

      expect(await readReviewCheckout(root)).toEqual({ head, status: "" });
    } finally {
      vi.unstubAllEnvs();
      await removeTempDir(gitDir);
    }
  });
});
