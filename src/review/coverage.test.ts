import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiffOwlConfigSchema } from "../config.js";
import { removeTempDir } from "../test/helpers.js";
import { blockingContextDegradations, readReviewCheckout, reviewPolicySha256 } from "./coverage.js";

describe("reviewPolicySha256", () => {
  it("includes the language-aware context version and focus in the policy hash", () => {
    const config = DiffOwlConfigSchema.parse({ rules: ["Flag hardcoded secrets."] });
    const expected = createHash("sha256")
      .update(
        JSON.stringify({
          version: 7,
          depth: "default",
          include: config.include,
          exclude: config.exclude,
          rules: config.rules,
          minConfidence: config.min_confidence,
          skipDocOnly: config.skip_doc_only,
          focus: config.focus,
        }),
      )
      .digest("hex");

    expect(reviewPolicySha256(config, "default")).toBe(expected);
  });

  it("does not reuse checkpoints from before caller selection considered visible imports", () => {
    const config = DiffOwlConfigSchema.parse({});
    const version6 = createHash("sha256")
      .update(
        JSON.stringify({
          version: 6,
          depth: "default",
          include: config.include,
          exclude: config.exclude,
          rules: config.rules,
          minConfidence: config.min_confidence,
          skipDocOnly: config.skip_doc_only,
          focus: config.focus,
        }),
      )
      .digest("hex");

    expect(reviewPolicySha256(config, "default")).not.toBe(version6);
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

  it("fails instead of reading another checkout when the disposable one loses its Git entry", async () => {
    const head = await git("rev-parse", "HEAD");
    // Inside the author's checkout, as when the temporary directory is: Git would find the
    // author's repository by walking up, and the bindings name it as well.
    const pinned = join(root, "pinned");
    await git("worktree", "add", "--detach", "--quiet", pinned, head);
    await rm(join(pinned, ".git"));
    vi.stubEnv("GIT_DIR", join(root, ".git"));
    vi.stubEnv("GIT_WORK_TREE", root);

    await expect(readReviewCheckout(pinned, { disposable: true })).rejects.toThrow();
  });

  it("reads a disposable checkout given by a relative path", async () => {
    const head = await git("rev-parse", "HEAD");
    const pinned = join(root, "..", `${basename(root)}-pinned`);
    await git("worktree", "add", "--detach", "--quiet", pinned, head);
    const cwd = process.cwd();
    try {
      // As when the temporary directory is itself configured as a relative path.
      process.chdir(dirname(pinned));
      expect(await readReviewCheckout(basename(pinned), { disposable: true })).toEqual({
        head,
        status: "",
      });
    } finally {
      process.chdir(cwd);
      await removeTempDir(pinned);
    }
  });

  it("reads a disposable checkout through the object store the repository was given", async () => {
    const head = await git("rev-parse", "HEAD");
    const objects = join(root, "..", `${basename(root)}-objects`);
    await rename(join(root, ".git", "objects"), objects);
    await mkdir(join(root, ".git", "objects"));
    const pinned = join(root, "..", `${basename(root)}-pinned`);
    try {
      vi.stubEnv("GIT_OBJECT_DIRECTORY", objects);
      await git("worktree", "add", "--detach", "--quiet", pinned, head);

      expect(await readReviewCheckout(pinned, { disposable: true })).toEqual({ head, status: "" });
    } finally {
      vi.unstubAllEnvs();
      await removeTempDir(pinned);
      await removeTempDir(objects);
    }
  });

  it("reads a live checkout through the index the caller selected", async () => {
    // What the caller's own `git status` reports: everything staged for deletion, then untracked.
    vi.stubEnv("GIT_INDEX_FILE", join(root, ".git", "alternate-index"));
    const callerStatus = await git("status", "--porcelain=v1", "-z", "--untracked-files=all");

    expect(callerStatus).not.toBe("");
    expect((await readReviewCheckout(root)).status).toBe(callerStatus);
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
