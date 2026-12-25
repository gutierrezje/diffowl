import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { z } from "zod";
import type { BoundaryValue, OpenCodePayloadInput } from "./wire.js";
import { createSingleReviewAssignment } from "../review/provenance.js";
import { createVerifiedTransport } from "./connection.js";
import { createOpenCodeReviewExecutor } from "./executor.js";
import { releaseOpenCodeDirectory, runOpenCodeReview } from "./review.js";

export type SendEvent = (payload: OpenCodePayloadInput) => void;
export const assignment = createSingleReviewAssignment(
  {
    backend: "opencode",
    requestedModel: "provider/model-1",
    source: { backend: "command", model: "command" },
  },
  { kind: "backend-default" },
);

const SERVER_VERSION = "1.19.6";
const SessionBodySchema = z.object({ permission: z.array(z.record(z.string(), z.string())) });
// OpenCode replaces the session's permissions with `tools` when a prompt has it.
const PromptBodySchema = z.object({ messageID: z.string(), tools: z.undefined().optional() });

/**
 * An executor that trusts the fixture server. The real check of who owns the port starts processes
 * for every connection, which can outlast a review's time limit on a busy Windows machine.
 * `connection.test.ts` reviews through the real check.
 */
export function createFixtureExecutor(
  port: number,
  reported: { version?: string } = { version: SERVER_VERSION },
) {
  return createOpenCodeReviewExecutor(assignment, {
    prepareServer: async () => ({
      healthy: true,
      protocol: "v1",
      ...reported,
      transport: createVerifiedTransport(port, async () => true),
    }),
    runReview: runOpenCodeReview,
    releaseDirectory: releaseOpenCodeDirectory,
  });
}

export async function startServer(options: {
  onPrompt: (response: ServerResponse, sendEvent: SendEvent, promptId: string) => void;
  onAbort?: () => void;
  /** Leave the requested permissions out of the created session. */
  ignorePermissions?: boolean;
  onMessages: (response: ServerResponse, promptId: string, sendEvent: SendEvent) => void;
}) {
  let eventStream: ServerResponse | undefined;
  let promptId = "";
  let resolveEventClosed!: () => void;
  const eventClosed = new Promise<void>((resolve) => (resolveEventClosed = resolve));
  const sendEvent: SendEvent = (payload) =>
    eventStream?.write(`data: ${JSON.stringify({ payload })}\n\n`);
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/global/health") {
      json(response, { healthy: true, version: SERVER_VERSION });
    } else if (path === "/global/event") {
      eventStream = response;
      response.on("close", resolveEventClosed);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(": connected\n\n");
    } else if (path === "/session") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => (body += chunk));
      request.on("end", () => {
        const { permission } = SessionBodySchema.parse(JSON.parse(body));
        json(
          response,
          options.ignorePermissions ? { id: "session" } : { id: "session", permission },
        );
      });
    } else if (path === "/session/session/prompt_async") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => (body += chunk));
      request.on("end", () => {
        promptId = PromptBodySchema.parse(JSON.parse(body)).messageID;
        options.onPrompt(response, sendEvent, promptId);
      });
    } else if (path === "/session/session/abort") {
      options.onAbort?.();
      json(response, true);
    } else if (path === "/session/session/message") {
      options.onMessages(response, promptId, sendEvent);
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = z.object({ port: z.number().int().positive() }).parse(server.address());
  return {
    port: address.port,
    eventClosed,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function json(response: ServerResponse, body: BoundaryValue): void {
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}
