import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DiffOwlConfigSchema } from "../config.js";
import { ReviewCancelledError } from "../review/errors.js";
import { createSingleReviewAssignment } from "../review/provenance.js";
import { runReview } from "./client.js";
import { createOpenCodeReviewExecutor } from "./executor.js";

const assignment = createSingleReviewAssignment(
  {
    backend: "opencode",
    requestedModel: "provider/model-1",
    source: { backend: "command", model: "command" },
  },
  { kind: "backend-default" },
);

afterEach(() => vi.restoreAllMocks());

describe("OpenCode review deadline", () => {
  it.each([false, true])("performs the final read with user cancellation = %s", async (cancel) => {
    const deadline = new AbortController();
    const user = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 30_000 ? deadline.signal : timeout(ms),
    );
    let messageReads = 0;
    const fixture = await startServer({
      onPrompt: () => setImmediate(() => deadline.abort()),
      onMessages: (response) => {
        messageReads += 1;
        if (cancel) user.abort();
        json(response, [
          {
            info: { role: "assistant", id: "message" },
            parts: [{ type: "text", text: 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}' }],
          },
        ]);
      },
    });
    try {
      const config = DiffOwlConfigSchema.parse({
        server: { port: fixture.port, auto_start: false },
        timeout: 30,
      });
      const executor = createOpenCodeReviewExecutor(assignment, {
        ensureServer: async () => `http://127.0.0.1:${fixture.port}`,
        isServerRunning: async () => true,
        runReview,
        releaseDirectory: async () => {},
      });
      const execution = executor.execute({
        review: {
          target: { kind: "staged" },
          directory: "/repo",
          config,
          depth: "default",
          signal: user.signal,
        },
      });
      if (cancel) await expect(execution).rejects.toBeInstanceOf(ReviewCancelledError);
      else expect((await execution).review.report.summary).toBe("ok");
      expect(messageReads).toBe(1);
    } finally {
      await fixture.close();
    }
  });
});

async function startServer(options: {
  onPrompt: () => void;
  onMessages: (response: ServerResponse) => void;
}) {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/global/event") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(": connected\n\n");
    } else if (path === "/session") {
      json(response, { id: "session" });
    } else if (path === "/experimental/tool/ids") {
      json(response, []);
    } else if (path === "/session/session/prompt_async") {
      json(response, true);
      options.onPrompt();
    } else if (path === "/session/session/abort") {
      json(response, true);
    } else if (path === "/session/session/message") {
      options.onMessages(response);
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = z.object({ port: z.number().int().positive() }).parse(server.address());
  return {
    port: address.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type TestResponse =
  | boolean
  | { id: string }
  | Array<{
      info: { role: "assistant"; id: string };
      parts: Array<{ type: "text"; text: string }>;
    }>;

function json(response: ServerResponse, body: TestResponse): void {
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}
