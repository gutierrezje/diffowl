import { isModelLine, modelLineVersion, selectModelLine } from "../review/model-lines.js";

export interface OpenCodeCatalogModel {
  provider: string;
  id: string;
  status?: string;
  enabled?: boolean;
  released?: number;
  variants?: readonly string[];
}

export class OpenCodeModelLineUnavailableError extends Error {}

export async function resolveOpenCodeModelFromCatalog(
  requested: string,
  loadCatalog: () => Promise<readonly OpenCodeCatalogModel[]>,
): Promise<string> {
  const { modelID } = splitOpenCodeModel(requested);
  const catalog = isModelLine(modelID) ? await loadCatalog() : [];
  return resolveOpenCodeModel(requested, catalog);
}

/** Resolve only within the requested provider. Explicit IDs remain pinned. */
export function resolveOpenCodeModel(
  requested: string,
  catalog: readonly OpenCodeCatalogModel[],
): string {
  const { providerID: provider, modelID: model } = splitOpenCodeModel(requested);
  if (!isModelLine(model)) return requested;

  const available = catalog.filter(
    (entry) =>
      entry.provider === provider &&
      entry.enabled !== false &&
      (entry.status === undefined || entry.status === "active"),
  );
  const selected = selectModelLine(model, available, (id) =>
    modelLineVersion(id.split("/").at(-1)!, model),
  );
  if (selected.kind === "selected") return `${provider}/${selected.model}`;
  if (selected.kind === "unavailable") {
    throw new OpenCodeModelLineUnavailableError(
      `OpenCode cannot resolve model line "${requested}" for this provider. Pin an explicit model ID.`,
    );
  }
  throw new Error(`OpenCode model line "${requested}" is ambiguous. Pin an explicit model ID.`);
}

export function splitOpenCodeModel(model: string) {
  const slash = model.indexOf("/");
  if (slash < 1 || slash === model.length - 1)
    throw new Error("OpenCode model must use provider/model format.");
  return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
}
