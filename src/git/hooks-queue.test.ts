import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeTempDir } from "../test/helpers.js";
import {
  checkRecentHookFailure,
  formatHookFailure,
  enqueuePendingReview,
  isHookQueueStopFailure,
  listPendingReviews,
  type HookReviewProcess,
  type HookReviewProcessRequest,
  runPendingHookReviews,
} from "./hooks.js";

interface ReviewProcessFixture {
  process: HookReviewProcess;
  commits: string[];
}

const originalCwd = process.cwd();
let tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  process.chdir(originalCwd);
  await Promise.all(tempDirs.map((dir) => removeTempDir(dir)));
  tempDirs = [];
});

describe("isHookQueueStopFailure", () => {
  it("stops on quota and rate-limit failures", () => {
    expect(isHookQueueStopFailure("Provider quota or rate limit reached: 429")).toBe(true);
    expect(isHookQueueStopFailure("insufficient_quota")).toBe(true);
  });

  it("stops on auth, server, and missing OpenCode failures", () => {
    expect(isHookQueueStopFailure("Unauthorized: invalid API key")).toBe(true);
    expect(isHookQueueStopFailure("OpenCode server is not running on port 4096")).toBe(true);
    expect(isHookQueueStopFailure("opencode: command not found")).toBe(true);
  });

  it("stops on Codex runtime, authentication, and protocol failures", () => {
    expect(
      isHookQueueStopFailure("Codex review failed: App Server executable was not found."),
    ).toBe(true);
    expect(isHookQueueStopFailure("Codex review failed: Codex account is not authenticated.")).toBe(
      true,
    );
    expect(
      isHookQueueStopFailure(
        "Codex review failed: Codex protocol generation failed during review.",
      ),
    ).toBe(true);
  });

  it("allows timeouts and generic review failures to keep draining the queue", () => {
    expect(isHookQueueStopFailure("Review timed out after 900s")).toBe(false);
    expect(
      isHookQueueStopFailure(
        "Codex review failed: Codex protocol evidence timed out during version.",
      ),
    ).toBe(false);
    expect(isHookQueueStopFailure("Review failed: model returned empty output")).toBe(false);
    expect(isHookQueueStopFailure("Review started.")).toBe(false);
    expect(isHookQueueStopFailure(undefined)).toBe(false);
  });
});

describe("runPendingHookReviews", () => {
  it("keeps each commit's author and model override across workers and retries", async () => {
    const root = await createHookStatusRoot();
    process.chdir(root);
    const dir = join(root, ".diffowl");
    vi.stubEnv("DIFFOWL_AUTHOR", "openai");
    vi.stubEnv("DIFFOWL_MODEL", undefined);
    await enqueuePendingReview(dir, "a");
    vi.stubEnv("DIFFOWL_AUTHOR", "anthropic");
    vi.stubEnv("DIFFOWL_MODEL", "one-off");
    await enqueuePendingReview(dir, "b");
    await writeFile(
      join(dir, "pending-reviews", "c"),
      JSON.stringify({ sha: "c", queuedAt: new Date().toISOString() }),
    );
    vi.stubEnv("DIFFOWL_AUTHOR", "worker");
    vi.stubEnv("DIFFOWL_MODEL", "stale");
    for (const attempt of [1, 2]) {
      const observed: Record<string, (string | undefined)[]> = {};
      const failed = createReviewProcess("Review timed out after 900s");
      await runPendingHookReviews({
        reviewProcess: {
          async run(request) {
            const env = request.options.env;
            observed[String(request.args.at(-1))] = [
              env?.["DIFFOWL_AUTHOR"],
              env?.["DIFFOWL_MODEL"],
            ];
            await failed.process.run(request);
          },
        },
      });
      const failure = await checkRecentHookFailure();
      if (!failure) throw new Error("Missing hook failure");
      expect(formatHookFailure(failure)).toContain("diffowl review --commit a --author openai");
      expect(observed, "attempt " + attempt).toEqual({
        a: ["openai", undefined],
        b: ["anthropic", "one-off"],
        c: ["unknown", undefined],
      });
    }
  });

  it.each([
    [
      { author: "anthropic", model: "provider/one-off" },
      "--author anthropic --model provider/one-off",
    ],
    [{ author: "openai", model: "opus[1m]" }, "--author openai --model 'opus[1m]'"],
    [{}, "--author unknown"],
  ] as const)(
    "preserves queued choices in manual retry instructions for %j",
    async (selection, flags) => {
      const root = await createHookStatusRoot();
      process.chdir(root);
      const dir = join(root, ".diffowl", "pending-reviews");
      await mkdir(dir);
      const commit = "abc1234";
      await writeFile(
        join(dir, commit),
        JSON.stringify({ sha: commit, queuedAt: new Date().toISOString(), ...selection }),
      );
      vi.stubEnv("DIFFOWL_AUTHOR", "openai");
      vi.stubEnv("DIFFOWL_MODEL", "stale");
      for (const file of [
        join(root, ".diffowl", "last-hook-status.json"),
        join(dir, commit + ".result.json"),
      ]) {
        await writeFile(
          file,
          JSON.stringify({
            commit,
            exitCode: 1,
            timestamp: new Date().toISOString(),
            message: "Review failed.",
          }),
        );
        const failure = await checkRecentHookFailure();
        if (!failure) throw new Error("Missing hook failure");
        const command = `diffowl review --commit ${commit} ${flags}`;
        expect(formatHookFailure(failure)).toContain(`${command}\n  ${command} --depth shallow`);
      }
    },
  );

  it("reviews untouched commits before retrying older failures", async () => {
    const root = await createHookStatusRoot();
    process.chdir(root);
    const dir = join(root, ".diffowl");
    await enqueuePendingReview(dir, "failed-a");
    await writeFile(
      join(dir, "pending-reviews", "failed-a.result.json"),
      JSON.stringify({
        commit: "failed-a",
        exitCode: 1,
        timestamp: new Date().toISOString(),
        message: "Review timed out after 900s",
      }),
      "utf-8",
    );
    await new Promise((resolve) => setTimeout(resolve, 2));
    await enqueuePendingReview(dir, "fresh-b");
    await writeFile(join(dir, "hook-review.lock"), String(process.pid), "utf-8");

    const observedRetryStates: string[] = [];
    const observedQueueStates: string[] = [];
    const review = createReviewProcess("Review timed out after 900s", async (commit) => {
      if (commit !== "failed-a") return;
      const failed = (await listPendingReviews(dir)).find((item) => item.sha === commit);
      if (failed) {
        observedRetryStates.push(failed.attempt);
        observedQueueStates.push(failed.state);
      }
    });

    await runPendingHookReviews({ reviewProcess: review.process });

    expect(review.commits).toEqual(["fresh-b", "failed-a"]);
    expect(observedRetryStates).toEqual(["retry"]);
    expect(observedQueueStates).toEqual(["in-progress"]);
    expect(existsSync(join(dir, "active-hook-review.json"))).toBe(false);
    const log = await readFile(join(dir, "hook.log"), "utf-8");
    expect(log).toContain("reviewing queued commit fresh-b (first attempt)");
    expect(log).toContain("reviewing queued commit failed-a (retry)");
  });

  it("stops processing after a quota failure instead of retrying the whole queue", async () => {
    const root = await createHookStatusRoot();
    process.chdir(root);
    const dir = join(root, ".diffowl");
    await enqueuePendingReview(dir, "commit-a");
    await enqueuePendingReview(dir, "commit-b");
    await enqueuePendingReview(dir, "commit-c");

    const review = createReviewProcess(
      "Provider quota or rate limit reached: 429 Too Many Requests",
    );

    await runPendingHookReviews({ reviewProcess: review.process });

    expect(review.commits).toEqual(["commit-a"]);
  });

  it("continues the queue after a timeout failure", async () => {
    const root = await createHookStatusRoot();
    process.chdir(root);
    const dir = join(root, ".diffowl");
    await enqueuePendingReview(dir, "commit-a");
    await enqueuePendingReview(dir, "commit-b");

    const review = createReviewProcess("Review timed out after 900s");

    await runPendingHookReviews({ reviewProcess: review.process });

    expect(review.commits).toEqual(["commit-a", "commit-b"]);
  });

  it("starts the review without the commit's index binding or the worker lock", async () => {
    const root = await createHookStatusRoot();
    process.chdir(root);
    await enqueuePendingReview(join(root, ".diffowl"), "commit-a");
    const observed = join(root, "review-env.json");
    // `git commit` exports these to its hooks. The index is the commit's; the repository
    // location, added from a linked worktree, still names the repository the review is for.
    vi.stubEnv("GIT_DIR", join(root, ".git"));
    vi.stubEnv("GIT_WORK_TREE", root);
    vi.stubEnv("GIT_INDEX_FILE", join(root, ".git", "index"));
    vi.stubEnv("GIT_PREFIX", "");
    vi.stubEnv("DIFFOWL_HOOK_LOCK", join(root, ".diffowl", "hook-review.lock"));
    const script = `
      const { writeFileSync } = require("node:fs");
      const names = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "DIFFOWL_HOOK_LOCK"];
      writeFileSync(process.argv[1], JSON.stringify(names.filter((name) => name in process.env)));
      writeFileSync(
        process.env.DIFFOWL_HOOK_RESULT,
        JSON.stringify({ commit: "commit-a", exitCode: 0, timestamp: new Date().toISOString() }),
      );
    `;

    await runPendingHookReviews({
      reviewProcess: {
        async run({ command, options }) {
          await execa(command, ["-e", script, observed], options);
        },
      },
    });

    expect(JSON.parse(await readFile(observed, "utf-8"))).toEqual(["GIT_DIR", "GIT_WORK_TREE"]);
  });
});

async function createHookStatusRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "diffowl-hooks-queue-"));
  tempDirs.push(root);
  await execa("git", ["init"], { cwd: root });
  await writeFile(join(root, "README.md"), "test\n", "utf-8");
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
      "initial",
    ],
    { cwd: root },
  );
  await mkdir(join(root, ".diffowl"), { recursive: true });
  await writeFile(join(root, ".diffowl.yml"), "model: provider/model\n", "utf-8");
  return root;
}

function createReviewProcess(
  message: string,
  beforeResult?: (commit: string) => Promise<void>,
): ReviewProcessFixture {
  const commits: string[] = [];
  const process: HookReviewProcess = {
    async run({ args, options }: HookReviewProcessRequest): Promise<void> {
      const commitIndex = args.indexOf("--commit");
      const commit = args[commitIndex + 1];
      const resultPath = options.env?.["DIFFOWL_HOOK_RESULT"];
      if (commit === undefined || resultPath === undefined) {
        throw new Error("Hook review process request is missing its commit or result path.");
      }
      commits.push(commit);
      await beforeResult?.(commit);
      await writeFile(
        resultPath,
        JSON.stringify({
          commit,
          exitCode: 1,
          timestamp: new Date().toISOString(),
          message,
        }),
        "utf-8",
      );
    },
  };
  return { process, commits };
}
