import type { ModelListItem, ModelSelection, ModelVariant } from "@cursor/sdk";
import { resolveAdvertisedReasoning } from "../review/reasoning.js";
import { isModelLine, selectModelLine } from "../review/model-lines.js";

// A model can offer a thinking toggle alongside its effort levels. Expose one control.
const REASONING_PARAMETER_IDS = ["reasoning_effort", "effort", "reasoning", "thinking"];

export type ListedCursorModel = { id: string; name: string; reasoning: string[] };
export type CursorModelResolution = { model: ModelSelection; warning?: string };

export async function listCursorModels(): Promise<ListedCursorModel[]> {
  const { Cursor } = await import("@cursor/sdk");
  return summarizeCursorModels(await Cursor.models.list());
}

export function summarizeCursorModels(catalog: readonly ModelListItem[]): ListedCursorModel[] {
  return catalog.map((model) => ({
    id: model.id,
    name: model.displayName,
    reasoning: [...reasoningChoices(model).keys()],
  }));
}

export async function resolveCursorModel(
  requested: string,
  reasoning?: string,
): Promise<CursorModelResolution> {
  const { Cursor } = await import("@cursor/sdk");
  const catalog = await Cursor.models.list().catch((error: Error) => {
    // A pinned ID alone still works if the separate discovery endpoint is unavailable.
    if (!isModelLine(requested) && reasoning === undefined) return [];
    throw error;
  });
  return selectCursorModel(requested, catalog, reasoning);
}

export function selectCursorModel(
  requested: string,
  catalog: readonly ModelListItem[],
  reasoning?: string,
): CursorModelResolution {
  const selected = selectModelLine(requested, catalog);
  if (selected.kind !== "selected" && (selected.kind === "ambiguous" || isModelLine(requested))) {
    throw new Error(
      `Grok Build model "${requested}" is ${selected.kind}. Choose an explicit ID from diffowl grok-build models.`,
    );
  }
  const entry = selected.kind === "selected" ? selected.candidate : undefined;
  const id = entry?.id ?? requested;
  // Some plans require the complete parameter set even when there is only one choice.
  const fixed = entry?.variants?.length === 1 ? entry.variants[0] : undefined;
  const model = fixed ? selectionFromVariant(id, fixed) : { id };
  if (reasoning === undefined) return { model };

  const choices = reasoningChoices(entry);
  const resolved = resolveAdvertisedReasoning(
    `Grok Build model "${id}"`,
    reasoning,
    choices.keys(),
  );
  if (resolved.variant === undefined) return { model, warning: resolved.warning };
  return { model: choices.get(resolved.variant)! };
}

// The CLI and the worker use one projection of the account's allowed combinations.
function reasoningChoices(model: ModelListItem | undefined): Map<string, ModelSelection> {
  const choices = new Map<string, ModelSelection>();
  if (!model) return choices;
  const parameter = reasoningParameter(model);
  if (!parameter) return choices;
  if (!model.variants?.length) {
    const values = model.parameters?.find(({ id }) => id === parameter)?.values ?? [];
    for (const { value } of values) {
      choices.set(value, { id: model.id, params: [{ id: parameter, value }] });
    }
    return choices;
  }

  const defaults =
    model.variants
      .find((variant) => variant.isDefault)
      ?.params.filter(({ id }) => id !== parameter && id !== "fast") ?? [];
  const mismatches = (variant: ModelVariant) =>
    defaults.filter(
      ({ id, value }) => !variant.params.some((param) => param.id === id && param.value === value),
    ).length;
  const fast = (variant: ModelVariant) =>
    variant.params.some(({ id, value }) => id === "fast" && value === "true");
  // Avoid opting into Max or Fast when a regular variant supports the same effort.
  const ranked = [...model.variants].sort(
    (a, b) =>
      Number(!!a.isMaxMode) - Number(!!b.isMaxMode) ||
      Number(fast(a)) - Number(fast(b)) ||
      mismatches(a) - mismatches(b),
  );
  for (const variant of ranked) {
    const value = variant.params.find(({ id }) => id === parameter)?.value;
    if (value !== undefined && !choices.has(value))
      choices.set(value, selectionFromVariant(model.id, variant));
  }
  return choices;
}

function reasoningParameter(model: ModelListItem): string | undefined {
  const params = model.variants?.length
    ? model.variants.flatMap((variant) => variant.params)
    : (model.parameters ?? []);
  for (const name of REASONING_PARAMETER_IDS) {
    const match = params.find(({ id }) => id.toLowerCase().replaceAll("-", "_") === name);
    if (match) return match.id;
  }
  return undefined;
}

function selectionFromVariant(id: string, variant: ModelVariant): ModelSelection {
  const selection: ModelSelection = { id };
  if (variant.params.length > 0) selection.params = [...variant.params];
  if (variant.isMaxMode === true) selection.maxMode = true;
  return selection;
}
