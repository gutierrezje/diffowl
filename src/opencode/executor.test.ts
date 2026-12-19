import { once } from "node:events";
import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { DiffOwlConfig } from "../config.js";
import { ReviewCancelledError, ReviewTimeoutError } from "../review/errors.js";
import { createSingleReviewAssignment } from "../review/provenance.js";
import type { ReviewOptions, ReviewResult } from "../review/types.js";
import { createOpenCodeReviewExecutor } from "./executor.js";
import { releaseOpenCodeDirectory, runOpenCodeReview } from "./review.js";
import { createVerifiedFetch } from "./v2-connection.js";

const config: DiffOwlConfig = {
  server: { port: 4096, auto_start: false },
  context: { depth: "default" },
  retention: { hook_log_kb: 1024, failed_execution_days: 14, failed_execution_limit: 200 },
  gate: { fail_on_findings: false },
  timeout: 300,
  min_confidence: "medium",
  include: ["**/*"],
  exclude: [],
  rules: [],
  focus: [],
  skip_doc_only: true,
  verbose: false,
};

function reviewOptions(overrides: Partial<ReviewOptions> = {}): ReviewOptions {
  return {
    target: { kind: "staged" },
    directory: "/repo",
    config,
    depth: "default",
    ...overrides,
  };
}

function result(overrides: Partial<ReviewResult> = {}): ReviewResult {
  return {
    report: {
      summary: "summary",
      findings: [],
      timings: [{ phase: "model", label: "Model", ms: 7 }],
    },
    sessionId: "session",
    ...overrides,
  };
}

const assignment = createSingleReviewAssignment(
  {
    backend: "opencode",
    requestedModel: "provider/model",
    source: { backend: "command", model: "command" },
  },
  { kind: "backend-default" },
);

const server = { healthy: true, version: "1.19.6" };
const releaseDirectory = async () => {};

describe("createOpenCodeReviewExecutor", () => {
  it.each([
    { autoStart: false, version: "2.5.1" },
    { autoStart: true, version: "2.5.1" },
    { autoStart: false, version: "1.17.7" },
  ])(
    "never sends a review or cleanup to a replacement listener ($version, auto_start=$autoStart)",
    async ({ autoStart, version }) => {
      const requests: string[] = [];
      const replacement = createServer((request, response) => {
        requests.push(request.url ?? "");
        if (request.url === "/global/health") {
          response.end(JSON.stringify({ healthy: true, version: "1.19.6" }));
        } else response.writeHead(403).end();
      });
      replacement.listen(0, "127.0.0.1");
      await once(replacement, "listening");
      try {
        const { port } = z.object({ port: z.number() }).parse(replacement.address());
        const verify = vi.fn(async () => false);
        const transport = createVerifiedFetch(port, verify);
        const prepared = version.startsWith("2.")
          ? {
              healthy: true,
              version,
              verifiedV2: { port, pid: process.pid, authenticated: false, transport },
            }
          : { healthy: true, version };
        const executor = createOpenCodeReviewExecutor(assignment, {
          ensureServer: async () => prepared,
          getRunningServer: async () => prepared,
          runReview: runOpenCodeReview,
          releaseDirectory: releaseOpenCodeDirectory,
        });
        const review = reviewOptions({
          config: { ...config, server: { port, auto_start: autoStart } },
          directory: process.cwd(),
          disposableDirectory: true,
        });

        await expect(executor.execute({ review })).rejects.toThrow();
        if (prepared.verifiedV2) {
          expect(requests).toEqual([]);
          expect(verify).toHaveBeenCalledTimes(2);
        } else {
          expect(requests).toEqual(["/global/health", "/global/health"]);
        }
      } finally {
        replacement.closeAllConnections();
        await new Promise<void>((resolve) => replacement.close(() => resolve()));
      }
    },
  );

  it.each(["cancel", "timeout"] as const)(
    "preserves cleanup warnings without a callback on %s",
    async (termination) => {
      const user = new AbortController();
      const timeout = new AbortController();
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
      const executor = createOpenCodeReviewExecutor(assignment, {
        ensureServer: async () => server,
        getRunningServer: async () => server,
        runReview: async (_options, _model, _reasoning, _server, _timeout, onWarning) => {
          if (termination === "cancel") user.abort();
          else timeout.abort();
          onWarning?.("OpenCode may still be running this review. session interruption failed.");
          throw new ReviewCancelledError("Review cancelled by user.");
        },
        releaseDirectory,
      });
      try {
        const execution = executor.execute({ review: reviewOptions({ signal: user.signal }) });
        await expect(execution).rejects.toBeInstanceOf(
          termination === "cancel" ? ReviewCancelledError : ReviewTimeoutError,
        );
        await expect(execution).rejects.toThrow(
          "OpenCode may still be running this review. session interruption failed.",
        );
      } finally {
        timeoutSpy.mockRestore();
      }
    },
  );

  it("preserves OpenCode preparation, status, and execution timing behavior", async () => {
    const ensureServer = vi.fn(async () => server);
    const getRunningServer = vi.fn(async () => server);
    const runReview = vi.fn(async (options: ReviewOptions) =>
      result({ sessionId: options.directory }),
    );
    const onStatus = vi.fn();
    const onWarning = vi.fn();
    const executor = createOpenCodeReviewExecutor(assignment, {
      ensureServer,
      getRunningServer,
      runReview,
      releaseDirectory,
    });

    const execution = await executor.execute({ review: reviewOptions(), onStatus, onWarning });

    expect(onStatus).toHaveBeenNthCalledWith(1, "Connecting to OpenCode...");
    expect(onStatus).toHaveBeenNthCalledWith(2, "Reviewing changes...");
    expect(getRunningServer).toHaveBeenCalledWith(4096, undefined, expect.any(AbortSignal));
    expect(ensureServer).not.toHaveBeenCalled();
    expect(runReview).toHaveBeenCalledWith(
      reviewOptions(),
      "provider/model",
      { kind: "backend-default" },
      server,
      expect.any(AbortSignal),
      onWarning,
    );
    expect(execution.review.report.timings).toEqual([{ phase: "model", label: "Model", ms: 7 }]);
    expect(execution.timings).toEqual([
      expect.objectContaining({
        phase: "server-ensure",
        label: "OpenCode server ensure",
        ms: expect.any(Number),
      }),
      expect.objectContaining({
        phase: "review-run",
        label: "OpenCode review run",
        ms: expect.any(Number),
      }),
    ]);
  });

  it("rejects when auto-start is disabled and OpenCode is unavailable", async () => {
    const ensureServer = vi.fn(async () => server);
    const getRunningServer = vi.fn(async () => null);
    const runReview = vi.fn(async () => result());
    const executor = createOpenCodeReviewExecutor(assignment, {
      ensureServer,
      getRunningServer,
      runReview,
      releaseDirectory,
    });

    await expect(executor.execute({ review: reviewOptions() })).rejects.toThrow(
      "OpenCode server is not running on port 4096",
    );
    expect(ensureServer).not.toHaveBeenCalled();
    expect(runReview).not.toHaveBeenCalled();
  });

  it("does not start OpenCode for an already cancelled review", async () => {
    const ensureServer = vi.fn(async () => server);
    const getRunningServer = vi.fn(async () => null);
    const runReview = vi.fn(async (options: ReviewOptions) => {
      expect(options.signal?.aborted).toBe(true);
      throw new Error("Review cancelled by user.");
    });
    const executor = createOpenCodeReviewExecutor(assignment, {
      ensureServer,
      getRunningServer,
      runReview,
      releaseDirectory,
    });
    const controller = new AbortController();
    controller.abort();

    await expect(
      executor.execute({
        review: reviewOptions({
          config: { ...config, server: { ...config.server, auto_start: true } },
          signal: controller.signal,
        }),
      }),
    ).rejects.toThrow("Review cancelled by user.");
    expect(ensureServer).not.toHaveBeenCalled();
    expect(runReview).not.toHaveBeenCalled();
    expect(getRunningServer).not.toHaveBeenCalled();
  });

  it("releases the server's state for a review checkout once the review ends", async () => {
    const steps: string[] = [];
    const executor = createOpenCodeReviewExecutor(assignment, {
      ensureServer: async () => server,
      getRunningServer: async () => server,
      runReview: async () => {
        steps.push("review");
        return result();
      },
      releaseDirectory: async (directory, port) => {
        steps.push(`release ${directory} on ${port}`);
      },
    });

    await executor.execute({
      review: reviewOptions({ directory: "/tmp/checkout", disposableDirectory: true }),
    });

    expect(steps).toEqual(["review", "release /tmp/checkout on 4096"]);
  });

  it("releases a review checkout when the review fails and reports the review's failure", async () => {
    const released: string[] = [];
    const executor = createOpenCodeReviewExecutor(assignment, {
      ensureServer: async () => server,
      getRunningServer: async () => server,
      runReview: async () => {
        throw new Error("Review timed out after 300 seconds");
      },
      releaseDirectory: async (directory) => {
        released.push(directory);
        throw new Error("connect ECONNREFUSED");
      },
    });

    await expect(
      executor.execute({
        review: reviewOptions({ directory: "/tmp/checkout", disposableDirectory: true }),
      }),
    ).rejects.toThrow("Review timed out after 300 seconds");
    expect(released).toEqual(["/tmp/checkout"]);
  });

  it("keeps the review result and warns when a review checkout cannot be released", async () => {
    const warnings: string[] = [];
    const executor = createOpenCodeReviewExecutor(assignment, {
      ensureServer: async () => server,
      getRunningServer: async () => server,
      runReview: async () => result({ sessionId: "kept" }),
      releaseDirectory: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    });

    const execution = await executor.execute({
      review: reviewOptions({ directory: "/tmp/checkout", disposableDirectory: true }),
      onWarning: (message) => warnings.push(message),
    });

    expect(execution.review.sessionId).toBe("kept");
    expect(warnings).toEqual([expect.stringContaining("connect ECONNREFUSED")]);
  });

  it("leaves the server's state for the live checkout in place", async () => {
    const released: string[] = [];
    const executor = createOpenCodeReviewExecutor(assignment, {
      ensureServer: async () => server,
      getRunningServer: async () => server,
      runReview: async () => result(),
      releaseDirectory: async (directory) => {
        released.push(directory);
      },
    });

    await executor.execute({ review: reviewOptions() });

    expect(released).toEqual([]);
  });

  it("preserves review timeout failures", async () => {
    const ensureServer = vi.fn(async () => server);
    const getRunningServer = vi.fn(async () => server);
    const runReview = vi.fn(async (options: ReviewOptions): Promise<ReviewResult> => {
      expect(options.config.timeout).toBe(300);
      throw new Error("Review timed out after 300 seconds");
    });
    const executor = createOpenCodeReviewExecutor(assignment, {
      ensureServer,
      getRunningServer,
      runReview,
      releaseDirectory,
    });

    await expect(executor.execute({ review: reviewOptions() })).rejects.toThrow(
      "Review timed out after 300 seconds",
    );
  });
});
