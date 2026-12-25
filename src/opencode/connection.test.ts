import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { createOpencodeClient } from "@opencode-ai/sdk";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { DiffOwlConfigSchema } from "../config.js";
import { assignment, json, startServer } from "./client.test-support.js";
import { createVerifiedTransport } from "./connection.js";
import { createOpenCodeReviewExecutor } from "./executor.js";
import { prepareReviewServer, releaseOpenCodeDirectory, runOpenCodeReview } from "./review.js";
import { ensureServer, defaultServerDependencies } from "./server.js";
import { netstatConnection } from "./server.test-support.js";
import { createV2Client } from "./v2-server.js";

it.each(["missing tool", "same process", "replacement", "unrelated image", "web"])(
  "only restarts a verified listener when health resets (%s)",
  async (scenario) => {
    const dir = await mkdtemp(join(tmpdir(), "diffowl-listener-"));
    const requests: string[] = [];
    const server = createServer((req) => {
      requests.push(req.url ?? "");
      req.socket.destroy();
    });
    let clientPort: number | undefined;
    server.on("connection", (socket) => {
      clientPort = socket.remotePort;
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const { port } = z.object({ port: z.number() }).parse(server.address());
      const current = scenario === "replacement" ? 22222 : 11111;
      const image = scenario === "unrelated image" ? "node" : "opencode";
      const kill = vi.fn(() => {
        throw new Error("restart attempted");
      });
      const result = ensureServer(port, {
        ...defaultServerDependencies,
        ensureDiffOwlDir: async () => dir,
        ensureOpenCodeDirectory: async () => dir,
        getDiffOwlDir: () => dir,
        windowsProcessImage: async () => null,
        windowsOpenCode: async () => "C:\\bin\\opencode.exe",
        realpath: async (path) => path,
        kill,
        execa: async (command, args = []) => {
          if (scenario === "missing tool")
            throw Object.assign(new Error("missing"), { code: "ENOENT" });
          if (args[0] === "--version") return { stdout: "1.19.6" };
          const subcommand = scenario === "web" ? "web" : "serve";
          if (command === "netstat" && args.includes("-p")) {
            if (!clientPort) await once(server, "connection");
            return { stdout: netstatConnection(port, clientPort, 11111) };
          }
          if (command === "powershell" && args.some((arg) => arg.includes("GetOwnerSid")))
            return { stdout: `C:\\bin\\${image}.exe` };
          if (command === "netstat")
            return { stdout: `TCP 127.0.0.1:${port} 0.0.0.0:0 LISTENING ${current}` };
          if (command === "which") return { stdout: "/bin/opencode" };
          if (command === "readlink") return { stdout: "/bin/" + image };
          if (command === "cat") return { stdout: [image, subcommand, ""].join("\0") };
          if (args.includes("comm=")) return { stdout: image };
          if (command !== "lsof") return { stdout: image + " " + subcommand };
          if (args.includes("-d")) return { stdout: "ftxt\nn/bin/" + image };
          if (!args.includes("-Fpun")) return { stdout: String(current) };
          if (!clientPort) await once(server, "connection");
          const peer = args.includes("-sTCP:ESTABLISHED") ? `->127.0.0.1:${clientPort}` : "";
          return { stdout: `p11111\nu${process.geteuid?.()}\nn127.0.0.1:${port}${peer}` };
        },
      });
      if (scenario === "missing tool") {
        await expect(result).rejects.toThrow(process.platform === "win32" ? "PowerShell" : "lsof");
        expect(requests).toEqual([]);
      } else if (scenario === "web") {
        await expect(result).rejects.toThrow(/already in use/);
        expect(requests).toEqual(["/global/health"]);
      } else if (scenario === "unrelated image") {
        await expect(result).rejects.toThrow(/executable/);
        expect(requests).toEqual(["/global/health"]);
      } else {
        await expect(result).rejects.toThrow(
          scenario === "same process"
            ? "restart attempted"
            : "changed during the OpenCode health check",
        );
        expect(requests).toEqual(["/global/health"]);
      }
      if (scenario === "same process") expect(kill).toHaveBeenCalledWith(11111, "SIGTERM");
      else expect(kill).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

// Every other review in these tests trusts its fixture server.
it(
  "reviews through the real check of which process owns the port",
  { timeout: 60_000 },
  async () => {
    const fixture = await startServer({
      onPrompt: (response) => response.writeHead(204).end(),
      onMessages: (response, promptId) =>
        json(response, [
          {
            info: {
              role: "assistant",
              id: "message",
              parentID: promptId,
              finish: "stop",
              time: { created: 1, completed: 2 },
            },
            parts: [{ type: "text", text: 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}' }],
          },
        ]),
    });
    let owner: number | undefined;
    try {
      const executor = createOpenCodeReviewExecutor(assignment, {
        prepareServer: async (config, signal) => {
          const server = await prepareReviewServer(config, signal);
          owner = server.listenerPid;
          return server;
        },
        runReview: runOpenCodeReview,
        releaseDirectory: releaseOpenCodeDirectory,
      });
      const { review } = await executor.execute({
        review: {
          target: { kind: "staged" },
          directory: "/repo",
          config: DiffOwlConfigSchema.parse({
            server: { port: fixture.port, auto_start: false },
            timeout: 60,
          }),
          depth: "default",
        },
      });
      expect(review.report.summary).toBe("ok");
      expect(owner).toBe(process.pid);
    } finally {
      await fixture.close();
    }
  },
);

it("rejects unverified sockets before the v1 SDK sends a global event request", async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end('data: {"payload":{"type":"server.connected"}}\n\n');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const verify = vi.fn(async (_clientPort: number) => false);
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address());
    const transport = createVerifiedTransport(port, verify);
    const client = createOpencodeClient({ baseUrl: `http://127.0.0.1:${port}`, ...transport });
    const onSseError = vi.fn();
    const { stream } = await client.global.event({ sseMaxRetryAttempts: 1, onSseError });
    try {
      expect(await stream.next()).toMatchObject({ done: true });
      expect(onSseError).toHaveBeenCalledOnce();
      expect(verify).toHaveBeenCalledOnce();
      expect(verify.mock.calls[0]?.[0]).toBeGreaterThan(0);
      expect(requests).toEqual([]);
    } finally {
      await stream.return(undefined);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("sends credentials only on verified sockets, including after an SDK reconnect", async () => {
  const received: (string | undefined)[] = [];
  const connections = new Map<number, Socket>();
  const server = createServer((request, response) => {
    received.push(request.headers.authorization);
    response.writeHead(200, { connection: "close", "content-type": "application/json" });
    response.end('{"data":[]}');
  });
  server.on("connection", (socket) => {
    if (socket.remotePort) connections.set(socket.remotePort, socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  vi.stubEnv("OPENCODE_PASSWORD", "fixture-password");
  const checked: number[] = [];
  try {
    const { port } = z.object({ port: z.number() }).parse(server.address());
    const transport = createVerifiedTransport(port, async (clientPort) => {
      if (!connections.has(clientPort)) await once(server, "connection");
      checked.push(clientPort);
      return checked.length === 1;
    });
    const client = await createV2Client(port, {
      healthy: true,
      version: "2.5.1",
      protocol: "v2",
      port,
      listenerPid: process.pid,
      authenticated: true,
      transport,
    });

    await client.model.list({ types: ["chat"] });
    await expect(client.model.list({ types: ["chat"] })).rejects.toThrow();
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  expect(received).toEqual([
    `Basic ${Buffer.from("opencode:fixture-password").toString("base64")}`,
  ]);
  expect(checked).toHaveLength(2);
  expect(checked.map((port) => connections.get(port)?.bytesRead)).toEqual([expect.any(Number), 0]);
});
