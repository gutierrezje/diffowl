import { createOpencodeClient } from "@opencode-ai/sdk";
import { ensureServer, getRunningServer, type RunningServer } from "./server.js";
import { parseProviderPayload, type ProviderPayload } from "./provider-payload.js";
import { createV2Client } from "./v2-server.js";
import { listReadyV2Models } from "./v2-models.js";

/**
 * Get all available models from the OpenCode server.
 */
export async function getAvailableModels(
  port: number,
  options: { autoStart?: boolean; onWarning?: (message: string) => void } = {},
): Promise<string[]> {
  const running = await getRunningServer(port);
  if (running) return listServerModels(port, running);
  if (options.autoStart === false) {
    throw new Error(`OpenCode server is not running on port ${port}.`);
  }

  const server = await ensureServer(port);
  let models: string[] | undefined;
  try {
    models = await listServerModels(port, server);
    return models;
  } finally {
    if (!models?.length) {
      await server.stopStarted?.().catch((error: Error) => {
        options.onWarning?.(`Could not stop the OpenCode server setup started: ${error.message}`);
      });
    }
  }
}

async function listServerModels(port: number, health: RunningServer) {
  if (health.protocol === "v2") {
    const catalog = await listReadyV2Models(await createV2Client(port, health));
    return catalog
      .filter((model) => model.enabled && model.status === "active")
      .map((model) => `${model.provider}/${model.id}`)
      .sort();
  }

  const client = createOpencodeClient({
    baseUrl: `http://127.0.0.1:${port}`,
    ...health.transport,
  });

  const payload = parseProviderPayload(await client.provider.list());
  return listAvailableModels(payload);
}

export function listAvailableModels(payload: ProviderPayload | undefined): string[] {
  if (!payload) return [];

  return payload.all
    .filter((provider) => payload.connected.includes(provider.id))
    .flatMap((provider) =>
      Object.values(provider.models ?? {})
        .filter((model) => model.status === "active" || !model.status)
        .map((model) => `${provider.id}/${model.id}`),
    )
    .sort();
}
