import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createVerifiedTransport } from "./connection.js";
import {
  extractPermissionRequest,
  extractSessionId,
  extractSessionMessageResult,
  normalizeOpenCodeEvent,
  updateTextPart,
  handledAwaitable,
  opencodeDirectoryOptions,
  releaseDirectory,
  resolveReasoningVariant,
} from "./client.js";
import type { ReviewContextDepth } from "../config.js";
import { sessionPermissions } from "./tools.js";

describe("normalizeOpenCodeEvent", () => {
  it("normalizes handled SDK event envelopes", () => {
    expect(
      normalizeOpenCodeEvent({
        payload: { type: "session.idle", properties: { sessionID: "session-1" } },
      }),
    ).toEqual({ type: "session-idle", sessionId: "session-1" });
  });

  it("rejects malformed handled events instead of producing partial states", () => {
    expect(
      normalizeOpenCodeEvent({
        payload: { type: "message.part.updated", properties: { part: { type: "text" } } },
      }),
    ).toBeUndefined();
    expect(normalizeOpenCodeEvent({ payload: "invalid" })).toBeUndefined();
    expect(normalizeOpenCodeEvent(null)).toBeUndefined();
    expect(
      normalizeOpenCodeEvent({
        payload: {
          type: "session.idle",
          properties: { sessionID: "session-1" },
          nonJsonValue: new Date("2026-08-21T00:00:00.000Z"),
        },
      }),
    ).toBeUndefined();
  });

  it("normalizes message updates into distinct local variants", () => {
    expect(
      normalizeOpenCodeEvent({
        payload: {
          type: "message.part.updated",
          properties: {
            part: {
              type: "text",
              id: "part-1",
              sessionID: "session-1",
              messageID: "message-1",
              text: "review text",
            },
          },
        },
      }),
    ).toEqual({
      type: "text-part",
      sessionId: "session-1",
      messageId: "message-1",
      partId: "part-1",
      text: "review text",
    });

    expect(
      normalizeOpenCodeEvent({
        payload: {
          type: "message.updated",
          properties: {
            info: {
              role: "assistant",
              sessionID: "session-1",
              id: "message-1",
              error: { data: { message: "provider failed" } },
            },
          },
        },
      }),
    ).toEqual({
      type: "assistant-message",
      sessionId: "session-1",
      messageId: "message-1",
      error: new Error("provider failed"),
    });

    expect(
      normalizeOpenCodeEvent({
        payload: {
          type: "message.updated",
          properties: {
            info: {
              role: "assistant",
              sessionID: "session-1",
              id: "message-2",
              cost: 0.002,
              tokens: {
                input: 100,
                output: 25,
                reasoning: 0,
                cache: { read: 0, write: 0 },
              },
            },
          },
        },
      }),
    ).toEqual({
      type: "assistant-message",
      sessionId: "session-1",
      messageId: "message-2",
      usage: {
        tokens: {
          input: 100,
          output: 25,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        cost: 0.002,
      },
    });
  });

  it("normalizes session status and permission events", () => {
    expect(
      normalizeOpenCodeEvent({
        payload: {
          type: "session.status",
          properties: {
            sessionID: "session-1",
            status: { type: "retry", message: "rate limited" },
          },
        },
      }),
    ).toEqual({
      type: "session-status",
      sessionId: "session-1",
      status: "retry",
      message: "rate limited",
    });

    expect(
      normalizeOpenCodeEvent({
        payload: {
          type: "permission.updated",
          properties: {
            id: "permission-1",
            sessionID: "session-1",
            type: "bash",
          },
        },
      }),
    ).toEqual({
      type: "permission",
      request: {
        id: "permission-1",
        sessionID: "session-1",
        type: "bash",
      },
    });
  });

  it("normalizes active session errors", () => {
    expect(
      normalizeOpenCodeEvent(
        {
          payload: {
            type: "session.error",
            properties: {
              sessionID: "session-1",
              error: { data: { message: "database write failed" } },
            },
          },
        },
        "session-1",
      ),
    ).toEqual({
      type: "session-error",
      sessionId: "session-1",
      error: new Error("OpenCode session failed: database write failed"),
    });
  });

  it("filters handled events from other sessions when an active session is provided", () => {
    expect(
      normalizeOpenCodeEvent(
        {
          payload: {
            type: "session.idle",
            properties: { sessionID: "session-2" },
          },
        },
        "session-1",
      ),
    ).toBeUndefined();

    expect(
      normalizeOpenCodeEvent(
        {
          payload: {
            type: "message.part.updated",
            properties: {
              part: {
                type: "text",
                sessionID: "session-2",
                messageID: "message-1",
                text: "unrelated",
              },
            },
          },
        },
        "session-1",
      ),
    ).toBeUndefined();

    expect(
      normalizeOpenCodeEvent(
        {
          payload: {
            type: "permission.updated",
            properties: {
              id: "permission-1",
              sessionID: "session-2",
              type: "bash",
            },
          },
        },
        "session-1",
      ),
    ).toBeUndefined();
  });
});

describe("updateTextPart", () => {
  it("replaces repeated part updates and preserves distinct-part order", () => {
    const partsByMessageId = new Map<string, Map<string, string>>();

    expect(
      updateTextPart(partsByMessageId, {
        messageId: "message-1",
        partId: "part-a",
        text: "one",
      }),
    ).toBe("one");
    expect(
      updateTextPart(partsByMessageId, {
        messageId: "message-1",
        partId: "part-b",
        text: "two",
      }),
    ).toBe("onetwo");
    expect(
      updateTextPart(partsByMessageId, {
        messageId: "message-1",
        partId: "part-a",
        text: "updated",
      }),
    ).toBe("updatedtwo");
  });
});

describe("resolveReasoningVariant", () => {
  it("does not request a variant for backend-default reasoning", async () => {
    await expect(resolveReasoningVariant({}, "provider", "model", undefined)).resolves.toEqual({
      diagnostics: [],
    });
  });

  it("treats auto as an opaque explicit variant", async () => {
    await expect(resolveReasoningVariant({}, "provider", "model", "auto")).resolves.toEqual({
      variant: "auto",
      diagnostics: [
        'Could not validate reasoning variant "auto" for provider/model; sending the backend-native value unchanged. If the backend rejects it, remove the one-review `--reasoning` override or run `diffowl reasoning --reset` to clear the saved preference.',
      ],
    });
  });

  it("requests explicit variants when metadata is unavailable", async () => {
    await expect(resolveReasoningVariant({}, "provider", "model", "high")).resolves.toEqual({
      variant: "high",
      diagnostics: [
        'Could not validate reasoning variant "high" for provider/model; sending the backend-native value unchanged. If the backend rejects it, remove the one-review `--reasoning` override or run `diffowl reasoning --reset` to clear the saved preference.',
      ],
    });
  });

  it("skips explicit variants for models without reasoning support", async () => {
    const client = {
      provider: {
        list: async () => ({
          data: {
            all: [
              {
                id: "provider",
                models: {
                  model: {
                    id: "model",
                    capabilities: { reasoning: false },
                  },
                },
              },
            ],
          },
        }),
      },
    };

    const result = await resolveReasoningVariant(client, "provider", "model", "high");

    expect(result.variant).toBeUndefined();
    expect(result.diagnostics[0]).toContain("does not advertise reasoning support");
  });

  it("skips explicit variants missing from advertised model variants", async () => {
    const client = {
      provider: {
        list: async () => ({
          data: {
            all: [
              {
                id: "provider",
                models: {
                  model: {
                    id: "model",
                    capabilities: { reasoning: true },
                    variants: { low: {}, high: {} },
                  },
                },
              },
            ],
          },
        }),
      },
    };

    const result = await resolveReasoningVariant(client, "provider", "model", "max");

    expect(result.variant).toBeUndefined();
    expect(result.diagnostics).toEqual([
      'Reasoning variant "max" was requested, but provider/model does not advertise that variant; continuing with provider default. Advertised variants: "low", "high". Use one of those values, remove the one-review `--reasoning` override, or run `diffowl reasoning --reset` to clear the saved preference.',
    ]);
  });

  it("explains when a reasoning model advertises no selectable variants", async () => {
    const client = {
      provider: {
        list: async () => ({
          data: {
            all: [
              {
                id: "provider",
                models: {
                  model: {
                    id: "model",
                    capabilities: { reasoning: true },
                    variants: {},
                  },
                },
              },
            ],
          },
        }),
      },
    };

    const result = await resolveReasoningVariant(client, "provider", "model", "high");

    expect(result).toEqual({
      diagnostics: [
        'Reasoning variant "high" was requested, but provider/model does not advertise that variant; continuing with provider default. This model advertises no selectable reasoning variants. Remove the one-review `--reasoning` override or run `diffowl reasoning --reset` to clear the saved preference.',
      ],
    });
  });
});

describe("sessionPermissions", () => {
  // As in OpenCode, the last rule that matches decides, and a pattern can end in a wildcard.
  const action = (depth: ReviewContextDepth, permission: string, target: string) =>
    [...sessionPermissions(depth)]
      .reverse()
      .find(
        (rule) =>
          ["*", permission].includes(rule.permission) &&
          (rule.pattern.endsWith("*")
            ? target.startsWith(rule.pattern.slice(0, -1))
            : target === rule.pattern),
      )?.action ?? "ask";

  // OpenCode checks MCP resources as `read`. MCP and plugin tools can have any name.
  const denied: Array<[string, string]> = [
    ["read", "mcp:github:secret://token"],
    ["read", "mcp:github:*"],
    ...["bash", "edit", "task", "webfetch", "external_directory", "github_push"].map(
      (permission): [string, string] => [permission, "*"],
    ),
  ];
  const repositoryAccess = ["read", "grep", "glob"];

  it("denies everything in shallow mode", () => {
    for (const permission of repositoryAccess)
      expect(action("shallow", permission, "src/a.ts"), permission).toBe("deny");
    for (const [permission, target] of denied)
      expect(action("shallow", permission, target), `${permission} ${target}`).toBe("deny");
  });

  it("allows only reading and searching files in default mode", () => {
    for (const permission of repositoryAccess)
      expect(action("default", permission, "src/a.ts"), permission).toBe("allow");
    for (const [permission, target] of denied)
      expect(action("default", permission, target), `${permission} ${target}`).toBe("deny");
  });
});

describe("opencodeDirectoryOptions", () => {
  it("pins OpenCode operations to the explicit project root", () => {
    expect(opencodeDirectoryOptions("/project/root")).toEqual({
      query: { directory: "/project/root" },
    });
  });
});

describe("handledAwaitable", () => {
  it("preserves rejection for the eventual await", async () => {
    const promise = handledAwaitable(Promise.reject(new Error("boom")));

    await expect(promise).rejects.toThrow("boom");
  });
});

describe("extractSessionId", () => {
  it("returns a non-empty OpenCode session id", () => {
    expect(extractSessionId({ data: { id: "session-1" } })).toBe("session-1");
  });

  it("throws when the OpenCode session response is missing an id", () => {
    expect(() => extractSessionId({ data: {} })).toThrow("OpenCode session response missing id");
    expect(() => extractSessionId({ data: { id: "" } })).toThrow(
      "OpenCode session response missing id",
    );
  });
});

describe("extractSessionMessageResult", () => {
  it("extracts persisted assistant errors for the prompt", () => {
    expect(
      extractSessionMessageResult(
        {
          data: [
            {
              info: {
                role: "assistant",
                id: "message",
                parentID: "prompt",
                error: { data: { message: "database write failed" } },
              },
              parts: [],
            },
          ],
        },
        { promptId: "prompt" },
      ),
    ).toEqual({
      kind: "review-error",
      messageId: "message",
      error: new Error("OpenCode session failed: database write failed"),
    });
  });

  it("joins text parts and preserves the selected message's model", () => {
    expect(
      extractSessionMessageResult(
        {
          data: [
            {
              info: { role: "assistant", id: "old", parentID: "other" },
              parts: [{ type: "text", text: "older" }],
            },
            {
              info: {
                role: "assistant",
                id: "current",
                parentID: "prompt",
                providerID: "provider",
                modelID: "model",
              },
              parts: [
                { type: "reasoning", text: "hidden" },
                { type: "text", text: "FINAL_REVIEW_JSON\n" },
                { type: "text", text: '{"summary":"ok","findings":[]}' },
              ],
            },
          ],
        },
        { promptId: "prompt" },
      ),
    ).toEqual({
      kind: "text",
      text: 'FINAL_REVIEW_JSON\n{"summary":"ok","findings":[]}',
      messageId: "current",
      completed: false,
      model: "provider/model",
    });
  });

  it("returns an explicit empty result when no assistant result is available", () => {
    expect(extractSessionMessageResult({ data: [] }, { promptId: "prompt" })).toEqual({
      kind: "empty",
    });
  });
});

describe("extractPermissionRequest", () => {
  it("extracts valid permission.updated events", () => {
    expect(
      extractPermissionRequest(
        {
          type: "permission.updated",
          properties: {
            id: "perm-1",
            sessionID: "session-1",
            type: "bash",
            title: "rg config src",
          },
        },
        "session-1",
      ),
    ).toEqual({
      id: "perm-1",
      sessionID: "session-1",
      type: "bash",
      title: "rg config src",
    });
  });

  it("extracts valid permission.asked events", () => {
    expect(
      extractPermissionRequest(
        {
          type: "permission.asked",
          properties: {
            id: "perm-2",
            sessionID: "session-1",
            permission: "bash",
            patterns: ["rg config src", "git diff"],
          },
        },
        "session-1",
      ),
    ).toEqual({
      id: "perm-2",
      sessionID: "session-1",
      type: "bash",
      title: "rg config src, git diff",
    });
  });

  it("ignores malformed or cross-session permission events", () => {
    expect(
      extractPermissionRequest(
        { type: "permission.updated", properties: { sessionID: "session-2", type: "bash" } },
        "session-1",
      ),
    ).toBeUndefined();
    expect(
      extractPermissionRequest(
        { type: "permission.updated", properties: { id: "perm-1", sessionID: "session-1" } },
        "session-1",
      ),
    ).toBeUndefined();
  });
});

describe("releaseDirectory", () => {
  async function serve(status: number) {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.writeHead(status, { "content-type": "application/json" });
      response.end(status === 200 ? "true" : JSON.stringify({ message: "instance unavailable" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = z.object({ port: z.number() }).parse(server.address());
    const transport = createVerifiedTransport(port, async () => true);
    return {
      requests,
      port,
      transport,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  }

  it("asks the server to dispose the instance it keeps for the directory", async () => {
    const server = await serve(200);
    try {
      await releaseDirectory("/tmp/review checkout/tree", server.port, server.transport);
    } finally {
      await server.close();
    }

    expect(server.requests).toEqual([
      "POST /instance/dispose?directory=%2Ftmp%2Freview%20checkout%2Ftree",
    ]);
  });

  it("rejects when the server refuses", async () => {
    const server = await serve(500);
    try {
      await expect(
        releaseDirectory("/tmp/checkout", server.port, server.transport),
      ).rejects.toThrow("OpenCode request failed (phase=instance-dispose");
    } finally {
      await server.close();
    }
  });
});
