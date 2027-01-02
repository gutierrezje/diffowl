import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ensureDiffOwlDir } from "../config.js";
import { getSharedDiffOwlDir } from "../git/state-root.js";
import { writeFileAtomic } from "./settings-file.js";

/**
 * Which model each agent conversation is using.
 *
 * These clients can switch between model families, so naming the client does not identify the
 * author. Their shells carry a conversation ID but no model, and their hooks see both. The
 * installed hook records the model here, and author detection looks it up by conversation.
 *
 * Records live in the repository's shared state: an agent's sandbox can keep its shell from
 * reading the home directory, and an agent can commit from a different worktree than it opened.
 */
const SESSION_CLIENTS = {
  antigravity: {
    conversationVariable: "ANTIGRAVITY_CONVERSATION_ID",
    payload: z
      .object({ conversationId: z.string().min(1), modelName: z.string().optional() })
      .transform(({ conversationId, modelName }) => ({ id: conversationId, model: modelName })),
  },
  cursor: {
    conversationVariable: "CURSOR_CONVERSATION_ID",
    payload: z
      .object({ conversation_id: z.string().min(1), model: z.string().optional() })
      .transform(({ conversation_id, model }) => ({ id: conversation_id, model })),
  },
  opencode: {
    conversationVariable: "OPENCODE_SESSION_ID",
    payload: z
      .object({ sessionID: z.string().min(1), model: z.string().optional() })
      .transform(({ sessionID, model }) => ({ id: sessionID, model })),
  },
} as const;

export type SessionClient = keyof typeof SESSION_CLIENTS;

const RecordSchema = z.object({ model: z.string().min(1) });
const RECORD_NAME = /^[a-z]+-[0-9a-f]{64}\.json(\..+\.tmp)?$/;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export const sessionClients = Object.keys(SESSION_CLIENTS).filter(isSessionClient);

export function isSessionClient(client: string): client is SessionClient {
  return Object.hasOwn(SESSION_CLIENTS, client);
}

/** Record the model named by a client's hook payload. Without one, forget the last model. */
export async function recordSessionModel(client: SessionClient, payload: string): Promise<void> {
  const { id, model } = SESSION_CLIENTS[client].payload.parse(JSON.parse(payload));
  const directory = await recordDirectory();
  const path = join(directory, recordName(client, id));
  if (!model) {
    await rm(path, { force: true });
    return;
  }
  try {
    // This can be the first thing DiffOwl writes here, so keep the records out of Git.
    await ensureDiffOwlDir(dirname(directory));
    await mkdir(directory, { recursive: true });
    // A parallel shell command can read this record, so it must never see half of it.
    await writeFileAtomic(path, JSON.stringify({ model }));
  } catch (error) {
    // The old record can name a model this conversation no longer uses.
    await rm(path, { force: true }).catch(() => {});
    throw error;
  }
  await removeOldRecords(directory);
}

/** One entry per agent conversation this process runs in, with its model when a hook recorded one. */
export async function activeSessionModels(env: NodeJS.ProcessEnv): Promise<(string | undefined)[]> {
  const models: (string | undefined)[] = [];
  for (const client of sessionClients) {
    const id = env[SESSION_CLIENTS[client].conversationVariable];
    if (id) models.push(await readSessionModel(client, id));
  }
  return models;
}

async function readSessionModel(client: SessionClient, id: string): Promise<string | undefined> {
  try {
    const path = join(await recordDirectory(), recordName(client, id));
    if (await isExpired(path)) return undefined;
    return RecordSchema.parse(JSON.parse(await readFile(path, "utf-8"))).model;
  } catch {
    // A missing or unreadable record means an unknown author, never a failed review or commit.
    return undefined;
  }
}

async function recordDirectory(): Promise<string> {
  return join(await getSharedDiffOwlDir(), "agent-sessions");
}

/** The ID comes from another program, so hash it instead of trusting it as a file name. */
function recordName(client: SessionClient, id: string): string {
  return `${client}-${createHash("sha256").update(id).digest("hex")}.json`;
}

async function removeOldRecords(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    if (!RECORD_NAME.test(name)) continue;
    const path = join(directory, name);
    // Another hook can remove the same file first.
    if (await isExpired(path).catch(() => false)) await rm(path, { force: true }).catch(() => {});
  }
}

async function isExpired(path: string): Promise<boolean> {
  return (await stat(path)).mtimeMs < Date.now() - MAX_AGE_MS;
}
