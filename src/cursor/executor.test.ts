import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { describe, expect, it, vi } from "vitest";
import * as repositoryGuard from "../codex/repository-guard.js";
import { duringFinalCheck } from "../codex/repository-guard.test-support.js";
import type { DiffOwlConfig } from "../config.js";
import { ReviewCancelledError, ReviewTimeoutError } from "../review/errors.js";
import {
  CLEANUP_LIMIT_MS,
  holdTimeLimits,
  isRunning,
  REVIEW_LIMIT_MS,
} from "../test/time-limits.js";
import { reportUnreapedGroup } from "../test/helpers.js";
import { createCursorReviewExecutor } from "./executor.js";

const workerFixture = fileURLToPath(new URL("./fixtures/mock-worker.mjs", import.meta.url));

const config: DiffOwlConfig = {
  server: { port: 4096, auto_start: false },
  context: { depth: "default" },
  retention: { hook_log_kb: 1024, failed_execution_days: 14, failed_execution_limit: 200 },
  gate: { fail_on_findings: false },
  publish: { attribution: true },
  timeout: REVIEW_LIMIT_MS / 1_000,
  min_confidence: "medium",
  include: ["**/*"],
  exclude: [],
  rules: [],
  focus: [],
  skip_doc_only: false,
  verbose: false,
};

describe("createCursorReviewExecutor", () => {
  it("drains a repository snapshot before returning a setup cancellation", async () => {
    const directory = await createRepository("snapshot-timeout");
    const capture = repositoryGuard.captureRepositoryState;
    const controller = new AbortController();
    let settled = false;
    const spy = vi
      .spyOn(repositoryGuard, "captureRepositoryState")
      .mockImplementationOnce(async (...args) => {
        const snapshot = await capture(...args);
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 100));
        settled = true;
        return snapshot;
      });
    try {
      await expect(
        createFixtureExecutor("success").execute({
          review: {
            target: { kind: "staged" },
            directory,
            config,
            depth: "default",
            signal: controller.signal,
          },
        }),
      ).rejects.toBeInstanceOf(ReviewCancelledError);
      expect(settled).toBe(true);
    } finally {
      spy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("preserves cancellation when the final repository check exceeds its cleanup deadline", async () => {
    const directory = await createRepository("cancel-cleanup");
    const capture = repositoryGuard.captureRepositoryState;
    const controller = new AbortController();
    let calls = 0;
    let settled = false;
    const spy = vi
      .spyOn(repositoryGuard, "captureRepositoryState")
      .mockImplementation(async (...args) => {
        if (++calls === 2) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          settled = true;
        }
        return capture(...args);
      });
    try {
      await expect(
        createFixtureExecutor("timeout", undefined, { closeTimeoutMs: 50 }).execute({
          review: {
            target: { kind: "staged" },
            directory,
            config,
            depth: "default",
            signal: controller.signal,
            onProgress: (event) => {
              if (event.type === "session") controller.abort();
            },
          },
        }),
      ).rejects.toBeInstanceOf(ReviewCancelledError);
      expect(settled).toBe(true);
    } finally {
      spy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps a finished review when the final repository check outlasts the cleanup allowance", async () => {
    const directory = await createRepository("slow-check");
    const limits = holdTimeLimits();
    // The cleanup allowance must not run yet. If it does, this ends it and stops the check.
    duringFinalCheck(() => void limits.expire(CLEANUP_LIMIT_MS));
    try {
      await expect(
        createFixtureExecutor("success").execute({
          review: { target: { kind: "staged" }, directory, config, depth: "default" },
        }),
      ).resolves.toMatchObject({ review: { report: { findings: [] } } });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps a finished review when the final repository check is running at the review deadline", async () => {
    const directory = await createRepository("late-check");
    const limits = holdTimeLimits();
    duringFinalCheck(() => limits.expire(REVIEW_LIMIT_MS));
    try {
      await expect(
        createFixtureExecutor("success").execute({
          review: { target: { kind: "staged" }, directory, config, depth: "default" },
        }),
      ).resolves.toMatchObject({ review: { report: { findings: [] } } });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports cancellation during the final repository check after the review deadline", async () => {
    const directory = await createRepository("late-cancel");
    const controller = new AbortController();
    const limits = holdTimeLimits();
    duringFinalCheck(async () => {
      await limits.expire(REVIEW_LIMIT_MS);
      controller.abort();
    });
    try {
      await expect(
        createFixtureExecutor("success").execute({
          review: {
            target: { kind: "staged" },
            directory,
            config,
            depth: "default",
            signal: controller.signal,
          },
        }),
      ).rejects.toBeInstanceOf(ReviewCancelledError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("honors an already-aborted review before starting a worker", async () => {
    const controller = new AbortController();
    controller.abort();
    const executor = createCursorReviewExecutor({ model: "composer-2.5" });

    await expect(
      executor.execute({
        review: {
          target: { kind: "staged" },
          directory: process.cwd(),
          config,
          depth: "default",
          signal: controller.signal,
        },
      }),
    ).rejects.toBeInstanceOf(ReviewCancelledError);
  });

  it("fails clearly when a saved reasoning override cannot be represented by the SDK", async () => {
    const executor = createCursorReviewExecutor({
      model: "composer-2.5",
      reasoningVariant: "high",
    });

    await expect(
      executor.execute({
        review: {
          target: { kind: "staged" },
          directory: process.cwd(),
          config,
          depth: "default",
        },
      }),
    ).rejects.toMatchObject({
      category: "protocol",
      message: expect.stringContaining("reasoning.effort from .diffowl.yml"),
    });
  });

  it("rejects an empty model at construction", () => {
    expect(() => createCursorReviewExecutor({ model: " " })).toThrow("model must not be empty");
  });

  it("waits for a clean worker exit and reports the validated review", async () => {
    const directory = await createRepository("success");
    const evidenceRoot = await mkdtemp(join(tmpdir(), "diffowl-cursor-success-"));
    const evidencePath = join(evidenceRoot, "worker-evidence.txt");
    try {
      const progress: string[] = [];
      const execution = await createFixtureExecutor("success", evidencePath).execute({
        review: { target: { kind: "staged" }, directory, config, depth: "default" },
        onStatus: (message) => progress.push(message),
      });

      expect(execution).toMatchObject({
        review: { report: { summary: "fixture", findings: [] }, sessionId: "fixture-session" },
        effectiveModel: "composer-2.5",
      });
      expect(progress).toContain("Reviewing changes with Cursor SDK...");
      expect(await readFile(evidencePath, "utf8")).toContain("finished\n");
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(evidenceRoot, { recursive: true, force: true });
    }
  });

  it("accepts a bounded validation retry from the worker", async () => {
    const directory = await createRepository("retry");
    try {
      const execution = await createFixtureExecutor("retry").execute({
        review: { target: { kind: "staged" }, directory, config, depth: "default" },
      });
      expect(execution.review.report.summary).toBe("retried");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects an SDK tool outside the read-only allowlist", async () => {
    const directory = await createRepository("unsafe");
    try {
      await expect(
        createFixtureExecutor("unsafe", undefined, { closeTimeoutMs: 250 }).execute({
          review: { target: { kind: "staged" }, directory, config, depth: "default" },
        }),
      ).rejects.toMatchObject({
        category: "policy",
        message: expect.stringContaining("shell"),
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a malformed final document after the worker closes", async () => {
    const directory = await createRepository("malformed");
    try {
      await expect(
        createFixtureExecutor("malformed").execute({
          review: { target: { kind: "staged" }, directory, config, depth: "default" },
        }),
      ).rejects.toMatchObject({ category: "validation" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails closed when data follows the terminal result", async () => {
    const directory = await createRepository("after-result");
    try {
      await expect(
        createFixtureExecutor("after-result").execute({
          review: { target: { kind: "staged" }, directory, config, depth: "default" },
        }),
      ).rejects.toMatchObject({ category: "protocol" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a nonzero worker exit after a terminal result", async () => {
    const directory = await createRepository("after-result-nonzero");
    try {
      await expect(
        createFixtureExecutor("after-result-nonzero").execute({
          review: { target: { kind: "staged" }, directory, config, depth: "default" },
        }),
      ).rejects.toMatchObject({ category: "protocol" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("honors cancellation before the worker becomes ready", async () => {
    const directory = await createRepository("cancel");
    const evidenceRoot = await mkdtemp(join(tmpdir(), "diffowl-cursor-cancel-"));
    const evidencePath = join(evidenceRoot, "start.txt");
    const controller = new AbortController();
    try {
      const executor = createFixtureExecutor("hang-before-session", evidencePath);
      const execution = executor.execute({
        review: {
          target: { kind: "staged" },
          directory,
          config,
          depth: "default",
          signal: controller.signal,
        },
        onStatus: (message) => {
          if (message === "Reviewing changes with Cursor SDK...") controller.abort();
        },
      });
      await expect(execution).rejects.toBeInstanceOf(ReviewCancelledError);
      await expect(access(evidencePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(evidenceRoot, { recursive: true, force: true });
    }
  });

  it("stops a hung worker at the review deadline", async () => {
    const directory = await createRepository("timeout");
    const limits = holdTimeLimits();
    try {
      await expect(
        createFixtureExecutor("timeout").execute({
          review: {
            target: { kind: "staged" },
            directory,
            config,
            depth: "default",
            onProgress: (event) => {
              if (event.type === "session") void limits.expire(REVIEW_LIMIT_MS);
            },
          },
        }),
      ).rejects.toBeInstanceOf(ReviewTimeoutError);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a repository mutation observed after worker cleanup", async () => {
    const directory = await createRepository("mutation");
    const evidencePath = join(directory, "fixture-mutated.txt");
    try {
      await expect(
        createFixtureExecutor("mutate", evidencePath).execute({
          review: { target: { kind: "staged" }, directory, config, depth: "default" },
        }),
      ).rejects.toMatchObject({
        category: "policy",
        message: expect.stringContaining("fixture-mutated.txt"),
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("removes the SDK store after the worker exits", async () => {
    const directory = await createRepository("store");
    const evidenceRoot = await mkdtemp(join(tmpdir(), "diffowl-cursor-evidence-"));
    const evidencePath = join(evidenceRoot, "store.txt");
    try {
      await createFixtureExecutor("store", evidencePath).execute({
        review: { target: { kind: "staged" }, directory, config, depth: "default" },
      });
      const [storePath] = (await readFile(evidencePath, "utf8")).split("\n", 1);
      if (storePath === undefined) throw new Error("fixture did not report an SDK store path");
      await expect(access(storePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(evidenceRoot, { recursive: true, force: true });
    }
  });

  it("sanitizes the worker environment while preserving Cursor auth", async () => {
    const directory = await createRepository("environment");
    const evidenceRoot = await mkdtemp(join(tmpdir(), "diffowl-cursor-env-"));
    const evidencePath = join(evidenceRoot, "env.json");
    try {
      await createFixtureExecutor("env", evidencePath, {
        command: {
          executable: process.execPath,
          prefixArgs: [workerFixture, "env", evidencePath],
          env: {
            NODE_OPTIONS: "--no-addons",
            NODE_PATH: "/tmp/should-not-cross",
            TEST_CURSOR_SENTINEL: "should-not-cross",
            CURSOR_API_KEY: "fixture-key",
          },
        },
      }).execute({
        review: { target: { kind: "staged" }, directory, config, depth: "default" },
      });
      expect(JSON.parse((await readFile(evidencePath, "utf8")).split("\n", 1)[0] ?? "")).toEqual({
        nodeOptions: null,
        nodePath: null,
        testSentinel: null,
        apiKey: "fixture-key",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(evidenceRoot, { recursive: true, force: true });
    }
  });

  if (process.platform !== "win32") {
    it.each([false, true])("reports a lingering descendant, reaped late: %s", async (late) => {
      if (late) reportUnreapedGroup();
      const directory = await createRepository("lingering");
      const evidenceRoot = await mkdtemp(join(tmpdir(), "diffowl-cursor-lingering-"));
      const evidencePath = join(evidenceRoot, "pid.txt");
      try {
        await expect(
          createFixtureExecutor("lingering", evidencePath).execute({
            review: { target: { kind: "staged" }, directory, config, depth: "default" },
          }),
        ).rejects.toMatchObject({
          category: "teardown",
          message: "Cursor worker left running descendants after disposal.",
        });
        const pid = Number((await readFile(evidencePath, "utf8")).split("\n", 1)[0]);
        expect(Number.isInteger(pid)).toBe(true);
        expect(isRunning(pid)).toBe(false);
      } finally {
        await rm(directory, { recursive: true, force: true });
        await rm(evidenceRoot, { recursive: true, force: true });
      }
    });
  }
});

function createFixtureExecutor(
  scenario: string,
  evidencePath?: string,
  overrides: Partial<Parameters<typeof createCursorReviewExecutor>[0]> = {},
) {
  return createCursorReviewExecutor({
    model: "composer-2.5",
    command: {
      executable: process.execPath,
      prefixArgs: [workerFixture, scenario, evidencePath ?? ""],
    },
    closeTimeoutMs: CLEANUP_LIMIT_MS,
    ...overrides,
  });
}

async function createRepository(label: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), `diffowl-cursor-${label}-`));
  await execa("git", ["init", "--quiet", directory]);
  await writeFile(join(directory, "seed.txt"), "seed\n");
  return directory;
}
