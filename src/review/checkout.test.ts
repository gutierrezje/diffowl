import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTempDir } from "../test/helpers.js";
import { openReviewCheckout } from "./checkout.js";
import { ReviewCancelledError } from "./errors.js";

describe("openReviewCheckout", () => {
  let root: string;
  const git = async (...args: string[]) =>
    (await execa("git", ["-c", "commit.gpgsign=false", ...args], { cwd: root })).stdout;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "diffowl-checkout-"));
    await git("init", "-b", "main");
    await git("config", "user.email", "test@example.com");
    await git("config", "user.name", "Checkout Test");
    await writeFile(join(root, "price.ts"), "export const price = 10;\n");
    await git("add", ".");
    await git("commit", "-m", "first");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await removeTempDir(root);
  });

  it("pins the commit when the process carries a commit hook's Git bindings", async () => {
    const first = await git("rev-parse", "HEAD");
    await writeFile(join(root, "price.ts"), "export const price = 11;\n");
    await git("commit", "-am", "second");
    const warnings: string[] = [];
    vi.stubEnv("GIT_DIR", join(root, ".git"));
    vi.stubEnv("GIT_INDEX_FILE", join(root, ".git", "index"));

    const checkout = await openReviewCheckout(root, first, {
      onWarning: (message) => warnings.push(message),
    });
    try {
      expect(warnings).toEqual([]);
      expect(checkout.disposable).toBe(true);
      expect((await readFile(join(checkout.directory, "price.ts"), "utf8")).trimEnd()).toBe(
        "export const price = 10;",
      );
    } finally {
      await checkout.dispose();
      vi.unstubAllEnvs();
    }
    expect(await git("worktree", "list", "--porcelain")).not.toContain("diffowl-review-checkout-");
    // The pinned checkout has its own index; the author's must still match their HEAD.
    expect(await git("status", "--porcelain")).toBe("");
  });

  it("pins the commit of a work tree Git can only find through the process's bindings", async () => {
    const first = await git("rev-parse", "HEAD");
    await writeFile(join(root, "price.ts"), "export const price = 11;\n");
    await git("commit", "-am", "second");
    const gitDir = join(root, "..", `${basename(root)}-git`);
    await rename(join(root, ".git"), gitDir);
    const warnings: string[] = [];
    try {
      vi.stubEnv("GIT_DIR", gitDir);
      vi.stubEnv("GIT_WORK_TREE", root);
      vi.stubEnv("GIT_INDEX_FILE", join(gitDir, "index"));

      const checkout = await openReviewCheckout(root, first, {
        onWarning: (message) => warnings.push(message),
      });
      try {
        expect(warnings).toEqual([]);
        expect(checkout.disposable).toBe(true);
        expect((await readFile(join(checkout.directory, "price.ts"), "utf8")).trimEnd()).toBe(
          "export const price = 10;",
        );
      } finally {
        await checkout.dispose();
      }
      expect(await git("worktree", "list", "--porcelain")).not.toContain(
        "diffowl-review-checkout-",
      );
      expect(await git("status", "--porcelain")).toBe("");
    } finally {
      vi.unstubAllEnvs();
      await removeTempDir(gitDir);
    }
  });

  it("checks out the reviewed commit without running the project's checkout hook", async () => {
    const first = await git("rev-parse", "HEAD");
    await writeFile(join(root, "price.ts"), "export const price = 11;\n");
    await git("commit", "-am", "second");
    const hookRan = join(root, "hook-ran");
    const hook = join(root, ".git", "hooks", "post-checkout");
    await mkdir(join(root, ".git", "hooks"), { recursive: true });
    await writeFile(hook, `#!/bin/sh\ntouch '${hookRan.replaceAll("\\", "/")}'\n`);
    await chmod(hook, 0o755);
    const warnings: string[] = [];

    const checkout = await openReviewCheckout(root, first, {
      onWarning: (message) => warnings.push(message),
    });
    try {
      expect(checkout.directory).not.toBe(root);
      expect(checkout.disposable).toBe(true);
      expect((await readFile(join(checkout.directory, "price.ts"), "utf8")).trimEnd()).toBe(
        "export const price = 10;",
      );
      const pinned = await execa("git", ["status", "--porcelain", "--branch"], {
        cwd: checkout.directory,
      });
      expect(pinned.stdout).toBe("## HEAD (no branch)");
      expect(existsSync(hookRan)).toBe(false);
      expect(warnings).toEqual([]);
    } finally {
      await checkout.dispose();
    }

    expect(existsSync(checkout.directory)).toBe(false);
    expect((await readFile(join(root, "price.ts"), "utf8")).trimEnd()).toBe(
      "export const price = 11;",
    );
  });

  it("stops with a cancellation instead of reviewing the live checkout when the review is cancelled", async () => {
    const warnings: string[] = [];
    const cancelled = new AbortController();
    cancelled.abort();

    await expect(
      openReviewCheckout(root, await git("rev-parse", "HEAD"), {
        signal: cancelled.signal,
        onWarning: (message) => warnings.push(message),
      }),
    ).rejects.toBeInstanceOf(ReviewCancelledError);

    expect(warnings).toEqual([]);
    expect(await git("worktree", "list", "--porcelain")).not.toContain("diffowl-review-checkout-");
  });

  it("removes a checkout that Git left locked", async () => {
    const checkout = await openReviewCheckout(root, await git("rev-parse", "HEAD"));
    // Git holds this lock while it creates a worktree, and leaves it when it is interrupted.
    await git("worktree", "lock", "--reason", "initializing", checkout.directory);

    await checkout.dispose();

    expect(existsSync(checkout.directory)).toBe(false);
    expect(await git("worktree", "list", "--porcelain")).not.toContain("diffowl-review-checkout-");
  });

  // Git lists worktrees by folder name, so cover another one on either side of "tree".
  it.each(["a-other", "z-other"])(
    "leaves another worktree alone when the checkout is replaced by a link to it (%s)",
    async (name) => {
      const other = join(root, name);
      const checkout = await openReviewCheckout(root, await git("rev-parse", "HEAD"));
      await git("worktree", "add", "--detach", other);
      await git("worktree", "lock", other);
      await writeFile(join(other, "uncommitted.txt"), "keep");
      await rm(checkout.directory, { recursive: true });
      await symlink(other, checkout.directory, "junction");

      await checkout.dispose();

      expect(await readFile(join(other, "uncommitted.txt"), "utf8")).toBe("keep");
      const worktrees = await git("worktree", "list", "--porcelain");
      expect(worktrees).toContain(name);
      expect(worktrees).not.toContain("diffowl-review-checkout-");
    },
  );

  it("touches nothing when the checkout's parent is replaced by a link", async () => {
    const elsewhere = join(root, "elsewhere");
    const checkout = await openReviewCheckout(root, await git("rev-parse", "HEAD"));
    const parent = dirname(checkout.directory);
    await mkdir(elsewhere);
    await git("worktree", "add", "--detach", join(root, "other"));
    await symlink(join(root, "other"), join(elsewhere, "tree"), "junction");
    await rm(parent, { recursive: true });
    await symlink(elsewhere, parent, "junction");

    try {
      await checkout.dispose();
      expect(existsSync(join(elsewhere, "tree", "price.ts"))).toBe(true);
    } finally {
      await rm(parent, { force: true });
    }
  });

  it("keeps a staged review in the live checkout", async () => {
    const checkout = await openReviewCheckout(root, null);

    expect(checkout.directory).toBe(root);
    expect(checkout.disposable).toBe(false);
    await checkout.dispose();
    expect(existsSync(join(root, "price.ts"))).toBe(true);
  });

  it("reviews in the live checkout with a warning when the commit cannot be checked out", async () => {
    const warnings: string[] = [];

    const checkout = await openReviewCheckout(root, "0".repeat(40), {
      onWarning: (message) => warnings.push(message),
    });

    expect(checkout.directory).toBe(root);
    expect(checkout.disposable).toBe(false);
    expect(warnings).toEqual([expect.stringContaining("Reviewing in the live checkout")]);
    await checkout.dispose();
    expect(await git("worktree", "list", "--porcelain")).not.toContain("diffowl-review-checkout-");
  });
});
