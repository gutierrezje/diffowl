import { createOpencodeClient } from "@opencode-ai/sdk";
import { ensureServer, getServerHealth, serverAccessMessage } from "./server.js";
import { parseProviderPayload, type ProviderPayload } from "./provider-payload.js";
import { createV2Client } from "./v2-server.js";
import { listReadyV2Models } from "./v2-models.js";

/**
 * Get all available models from the OpenCode server.
 */
export async function getAvailableModels(
  port: number,
  options: { autoStart?: boolean } = {},
): Promise<string[]> {
  let health = await getServerHealth(port);
  if (health?.authenticationRequired) throw new Error(serverAccessMessage(port));
  if (!health?.healthy) {
    if (options.autoStart === false) {
      throw new Error(`OpenCode server is not running on port ${port}.`);
    }

    await ensureServer(port);
    health = await getServerHealth(port);
  }

  if (health?.authenticationRequired) throw new Error(serverAccessMessage(port));
  if (!health?.healthy) throw new Error("Could not verify the OpenCode server.");
  if (health.version?.startsWith("2.")) {
    const catalog = await listReadyV2Models(await createV2Client(port, health));
    return catalog
      .filter((model) => model.enabled && model.status === "active")
      .map((model) => `${model.provider}/${model.id}`)
      .sort();
  }

  const client = createOpencodeClient({
    baseUrl: `http://127.0.0.1:${port}`,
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
