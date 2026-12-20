import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OpenCodeClient } from "@opencode/client";
import { z } from "zod";
import { BASELINE_AGENT_INSTRUCTIONS } from "../eval/baseline.js";
import { REVIEW_AGENT_PROMPT, renderReviewAgentPrompt } from "../review/prompt.js";
import type { ReviewContextDepth } from "../config.js";
import type { V2Server } from "./server.js";

export const REVIEW_AGENT_ID = "diffowl-review";
const BASELINE_AGENT_ID = "diffowl-baseline";
// OpenCode reviews use the marker contract, so that is the text each agent is registered with.
const BASELINE_AGENT_PROMPT = renderReviewAgentPrompt("marker", BASELINE_AGENT_INSTRUCTIONS);
const ConfigContentSchema = z
  .object({
    agents: z.record(z.string(), z.json()).optional(),
  })
  .catchall(z.json());

export function reviewAgent(system: string): string {
  if (system === REVIEW_AGENT_PROMPT) return REVIEW_AGENT_ID;
  if (system === BASELINE_AGENT_PROMPT) return BASELINE_AGENT_ID;
  throw new Error("OpenCode 2 does not support custom review system prompts.");
}

export function reviewPermissions(depth: ReviewContextDepth) {
  return [
    { action: "*", resource: "*", effect: "deny" as const },
    ...(depth === "shallow"
      ? []
      : ["read", "glob", "grep"].map((action) => ({
          action,
          resource: "*",
          effect: "allow" as const,
        }))),
  ];
}

export function v2ConfigContent(): string {
  const existing = process.env["OPENCODE_CONFIG_CONTENT"];
  const config = ConfigContentSchema.parse(existing ? JSON.parse(existing) : {});
  return JSON.stringify({
    ...config,
    agents: {
      ...config.agents,
      [REVIEW_AGENT_ID]: {
        description: "DiffOwl read-only code reviewer",
        mode: "primary",
        system: REVIEW_AGENT_PROMPT,
        permissions: reviewPermissions("default"),
      },
      [BASELINE_AGENT_ID]: {
        description: "DiffOwl baseline reviewer",
        mode: "primary",
        system: BASELINE_AGENT_PROMPT,
        permissions: reviewPermissions("default"),
      },
    },
  });
}

// OpenCode 2 requires HTTP Basic authentication even for a loopback server. Store only
// passwords for DiffOwl's detached server. Unix files are owner-only. Windows inherits the profile ACL.
// The credential belongs to this OS user and port across checkouts and server
// restarts. A failed launch or concurrent stop cannot revoke another client's access.
function authDirectory(): string {
  return join(homedir(), ".diffowl", "opencode");
}

async function verifyAuthDirectory(create: boolean): Promise<boolean> {
  const directory = authDirectory();
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return false;
  if (
    !info.isDirectory() ||
    (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
  ) {
    throw new Error("OpenCode authentication directory is not private.");
  }
  return true;
}

export async function ensureOpenCodeDirectory() {
  await verifyAuthDirectory(true);
  return authDirectory();
}

function authPath(port: number): string {
  return join(authDirectory(), `${port}.password`);
}

async function readGeneratedPassword(port: number): Promise<string | undefined> {
  if (!(await verifyAuthDirectory(false))) return undefined;
  const path = authPath(port);
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    ) {
      throw new Error("OpenCode authentication file is not private.");
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export async function createV2ServerEnvironment(port: number): Promise<NodeJS.ProcessEnv> {
  const content = v2ConfigContent();
  let password = await serverPassword(port);
  if (!password) {
    const directory = await ensureOpenCodeDirectory();
    // Publish a fully written password atomically. Concurrent launches must use the
    // same password regardless of which process wins the race to bind the port.
    const temporary = join(directory, randomUUID());
    await writeFile(temporary, randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
    try {
      await link(temporary, authPath(port));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    } finally {
      await rm(temporary, { force: true });
    }
    password = await readGeneratedPassword(port);
  }
  if (!password) throw new Error("Could not create OpenCode server authentication.");
  return { OPENCODE_PASSWORD: password, OPENCODE_CONFIG_CONTENT: content };
}

async function serverPassword(port: number) {
  return (
    process.env["OPENCODE_PASSWORD"] ||
    process.env["OPENCODE_SERVER_PASSWORD"] ||
    readGeneratedPassword(port)
  );
}

export async function v2Headers(port: number): Promise<Record<string, string>> {
  const password = await serverPassword(port);
  return password
    ? { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
    : {};
}

export async function createV2Client(port: number, server: V2Server): Promise<OpenCodeClient> {
  if (server.port !== port) {
    throw new Error("Could not verify the OpenCode 2 server.");
  }
  const { OpenCode } = await import("@opencode/client");
  const headers = server.authenticated ? await v2Headers(port) : {};
  return OpenCode.make({
    baseUrl: `http://127.0.0.1:${port}`,
    headers,
    fetch: server.transport.fetch,
  });
}
