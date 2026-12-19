import { once } from "node:events";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createVerifiedTransport } from "./connection.js";
import { createV2Client } from "./v2-server.js";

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
      verifiedV2: { port, pid: process.pid, authenticated: true, transport: transport.fetch },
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
