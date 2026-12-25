import { z } from "zod";
import type { ReviewContextDepth } from "../config.js";
import type { ReviewOptions } from "../review/types.js";
import { OpenCodePayloadSchema, type OpenCodePayload, type OpenCodePayloadInput } from "./wire.js";

type PermissionResponse = "once" | "always" | "reject";

type PermissionClient = {
  postSessionIdPermissionsPermissionId?: (options: {
    path: { id: string; permissionID: string };
    body: { response: PermissionResponse };
  }) => Promise<object>;
  permission?: {
    reply?: (
      path: { requestID: string },
      options?: { body?: { reply: PermissionResponse; message?: string } },
    ) => Promise<object>;
  };
};

const PERMISSION_REPLY_TIMEOUT_MS = 5_000;

export interface PermissionRequest {
  id: string;
  sessionID: string;
  type: string;
  title?: string;
}

export interface SessionPermissionRule {
  permission: string;
  pattern: string;
  action: "allow" | "deny";
}

/**
 * The last rule that matches decides. The first one covers every other tool, including those from
 * MCP servers and plugins. OpenCode checks MCP resources as `read`, so they need a rule of their own.
 */
export function sessionPermissions(depth: ReviewContextDepth): SessionPermissionRule[] {
  const denyAll: SessionPermissionRule = { permission: "*", pattern: "*", action: "deny" };
  if (depth === "shallow") return [denyAll];
  return [
    denyAll,
    { permission: "glob", pattern: "*", action: "allow" },
    { permission: "grep", pattern: "*", action: "allow" },
    { permission: "read", pattern: "*", action: "allow" },
    { permission: "read", pattern: "mcp:*", action: "deny" },
  ];
}

export async function replyToPermissionRequest(
  client: PermissionClient,
  permission: PermissionRequest,
  onProgress: ReviewOptions["onProgress"],
): Promise<void> {
  // Reviews may use permissionless read/search tools from the prompt tool policy,
  // but any OpenCode permission prompt is treated as an escalation and rejected.
  const response: PermissionResponse = "reject";
  onProgress?.({
    type: "session",
    message: `OpenCode permission ${response}: ${permission.title ?? permission.type}`,
    sessionId: permission.sessionID,
  });

  await withTimeout(
    replyWithAvailableEndpoint(client, permission, response),
    PERMISSION_REPLY_TIMEOUT_MS,
  );
}

async function replyWithAvailableEndpoint(
  client: PermissionClient,
  permission: PermissionRequest,
  response: PermissionResponse,
): Promise<void> {
  if (client.permission?.reply) {
    await client.permission.reply(
      { requestID: permission.id },
      { body: { reply: response, message: "DiffOwl review depth policy" } },
    );
    return;
  }

  if (client.postSessionIdPermissionsPermissionId) {
    await client.postSessionIdPermissionsPermissionId({
      path: { id: permission.sessionID, permissionID: permission.id },
      body: { response },
    });
  }
}

export function extractPermissionRequest(
  payload: OpenCodePayloadInput,
  expectedSessionId?: string,
): PermissionRequest | undefined {
  const parsedPayload = OpenCodePayloadSchema.safeParse(payload);
  if (!parsedPayload.success) {
    return undefined;
  }

  return extractPermissionRequestFromPayload(parsedPayload.data, expectedSessionId);
}

export function extractPermissionRequestFromPayload(
  payload: OpenCodePayload,
  expectedSessionId?: string,
): PermissionRequest | undefined {
  const { type, properties } = payload;

  const parsedSessionId = z.string().safeParse(properties["sessionID"]);
  if (!parsedSessionId.success) {
    return undefined;
  }
  const sessionId = parsedSessionId.data;
  if (expectedSessionId !== undefined && sessionId !== expectedSessionId) {
    return undefined;
  }

  if (type === "permission.updated") {
    const id = z.string().safeParse(properties["id"]);
    const permissionType = z.string().safeParse(properties["type"]);
    if (
      !id.success ||
      id.data.trim() === "" ||
      !permissionType.success ||
      permissionType.data.trim() === ""
    ) {
      return undefined;
    }

    const request: PermissionRequest = {
      id: id.data,
      sessionID: sessionId,
      type: permissionType.data,
    };
    const title = z.string().safeParse(properties["title"]);
    if (title.success) request.title = title.data;
    return request;
  }

  if (type === "permission.asked") {
    const id = z.string().safeParse(properties["id"]);
    const permission = z.string().safeParse(properties["permission"]);
    if (
      !id.success ||
      id.data.trim() === "" ||
      !permission.success ||
      permission.data.trim() === ""
    ) {
      return undefined;
    }

    const request: PermissionRequest = {
      id: id.data,
      sessionID: sessionId,
      type: permission.data,
    };
    const patterns = z.array(z.string()).safeParse(properties["patterns"]);
    if (patterns.success) request.title = patterns.data.join(", ");
    return request;
  }

  return undefined;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("permission reply timed out")), ms);
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}
