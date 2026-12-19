import type { OpenCodeClient } from "@opencode/client";
import { isModelLine } from "../review/model-lines.js";
import {
  OpenCodeModelLineUnavailableError,
  resolveOpenCodeModel,
  splitOpenCodeModel,
  type OpenCodeCatalogModel,
} from "./model-catalog.js";
import { waitForV2Value } from "./v2-readiness.js";

export async function loadV2Catalog(
  client: OpenCodeClient,
  directory?: string,
  signal?: AbortSignal,
): Promise<OpenCodeCatalogModel[]> {
  const input: Parameters<typeof client.model.list>[0] =
    directory === undefined ? { types: ["chat"] } : { types: ["chat"], location: { directory } };
  const response = await client.model.list(input, signal ? { signal } : undefined);
  return response.data.map((model) => ({
    provider: model.providerID,
    id: model.id,
    status: model.status,
    enabled: model.enabled,
    released: model.time.released,
    variants: model.variants.map((variant) => variant.id),
  }));
}

export async function resolveV2Model(
  requested: string,
  needMetadata: boolean,
  loadCatalog: (signal: AbortSignal) => Promise<OpenCodeCatalogModel[]>,
  signal: AbortSignal,
) {
  const { modelID } = splitOpenCodeModel(requested);
  let catalog: OpenCodeCatalogModel[] = [];
  if (isModelLine(modelID)) {
    const ready = await waitForV2Value(async (requestSignal) => {
      const entries = await loadCatalog(requestSignal);
      try {
        resolveOpenCodeModel(requested, entries);
        return entries;
      } catch (error) {
        if (error instanceof OpenCodeModelLineUnavailableError) return undefined;
        throw error;
      }
    }, signal);
    catalog = ready ?? [];
  } else if (needMetadata) {
    // Pinned IDs do not depend on catalog availability. Metadata is advisory.
    try {
      catalog = await loadCatalog(AbortSignal.any([signal, AbortSignal.timeout(3000)]));
    } catch {
      signal.throwIfAborted();
    }
  }
  const model = resolveOpenCodeModel(requested, catalog);
  const resolved = splitOpenCodeModel(model);
  return {
    model,
    metadata: catalog.find(
      (entry) => entry.provider === resolved.providerID && entry.id === resolved.modelID,
    ),
  };
}

export async function listReadyV2Models(client: OpenCodeClient): Promise<OpenCodeCatalogModel[]> {
  const signal = AbortSignal.timeout(60000);
  return (
    (await waitForV2Value(async (requestSignal) => {
      const models = await loadV2Catalog(client, process.cwd(), requestSignal);
      return models.some((model) => model.enabled && model.status === "active")
        ? models
        : undefined;
    }, signal)) ?? []
  );
}
