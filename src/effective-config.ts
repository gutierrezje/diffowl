import { canRouteReviewer, loadReviewers, selectReviewer } from "./reviewers.js";
import { loadConfigWithDiagnostics, type DiffOwlConfig } from "./config.js";
import { loadReviewPreferences, type ReviewPreferences } from "./review-preference.js";
import {
  formatReviewBackend,
  parseBackendModel,
  parseReviewBackend,
  type ReviewBackend,
  type ReviewSelection,
} from "./review/backend-selection.js";
import {
  BACKEND_DEFAULT_REASONING,
  selectReasoningVariant,
  type ReasoningSelection,
  type ReasoningVariant,
} from "./review/reasoning.js";

const MAX_REASONING_TIMEOUT_WARNING_SECONDS = 300;

export class MissingModelError extends Error {
  readonly backend: ReviewBackend;

  constructor(backend: ReviewBackend = "opencode", legacyModel?: string) {
    const legacyGuidance =
      legacyModel === undefined
        ? ""
        : ` Legacy .diffowl.yml model "${legacyModel}" is no longer used. To keep it as your OpenCode preference, run \`diffowl backend opencode\` and then \`diffowl model ${legacyModel}\`; then remove model from .diffowl.yml.`;
    super(
      `No model selected for ${formatReviewBackend(backend)}. Run \`diffowl model <${
        backend === "opencode" ? "provider/model" : "model-id"
      }>\`.${legacyGuidance}`,
    );
    this.backend = backend;
  }
}

export type EffectiveConfig = {
  config: DiffOwlConfig;
  reasoning: ReasoningSelection;
  selection: ReviewSelection;
  warnings: string[];
  route?: ReturnType<typeof selectReviewer>;
};

export type EffectiveReviewOverrides = {
  author?: string;
  backend?: string;
  model?: string;
  reasoning?: string;
};

type ResolvedReviewBackendPreference = Pick<ReviewSelection, "backend"> & {
  source: ReviewSelection["source"]["backend"];
};

type ResolvedReviewModel = {
  requestedModel: string;
  source: ReviewSelection["source"]["model"];
};

type SavedModelSelection = ReviewPreferences["models"][number];

export async function loadEffectiveReviewConfig(
  overrides: EffectiveReviewOverrides = {},
  env: Record<string, string | undefined> = process.env,
): Promise<EffectiveConfig> {
  const loaded = await loadConfigWithDiagnostics();
  const legacyReasoningEffort = loaded.diagnostics.find(
    (diagnostic) => diagnostic.kind === "legacy-reasoning",
  )?.effort;
  const legacyModel = loaded.diagnostics.find(
    (diagnostic) => diagnostic.kind === "legacy-model",
  )?.model;
  const directBackend =
    overrides.backend === undefined ? undefined : parseReviewBackend(overrides.backend);
  const environmentModel = env["DIFFOWL_MODEL"]?.trim() || undefined;
  const canSelectWithoutPreferences =
    directBackend !== undefined &&
    (overrides.model !== undefined || environmentModel !== undefined);
  const loadedPreferences = canSelectWithoutPreferences
    ? await loadExplicitReviewPreferences()
    : { preferences: await loadReviewPreferences(), warnings: [] };
  const { preferences } = loadedPreferences;
  const route =
    overrides.author !== undefined &&
    canRouteReviewer(directBackend, overrides.model ?? environmentModel)
      ? selectReviewer(await loadReviewers(), overrides.author)
      : undefined;
  const { backend, source: backendSource } = route
    ? { backend: route.candidate.backend, source: "local" as const }
    : resolveReviewBackendPreference(preferences, directBackend);
  const savedSelection = preferences.models.find((candidate) => candidate.backend === backend);
  const model = resolveReviewModel({
    backend,
    commandModel: overrides.model,
    environmentModel,
    legacyModel,
    savedSelection: route?.candidate ?? savedSelection,
    savedSource: !route && preferences.kind === "legacy" ? "legacy" : "local",
  });
  const selection: ReviewSelection = {
    backend,
    requestedModel: model.requestedModel,
    source: { backend: backendSource, model: model.source },
  };
  const savedVariant =
    route?.candidate.reasoning?.variant ??
    (savedSelection?.model === model.requestedModel && "reasoning" in savedSelection
      ? savedSelection.reasoning?.variant
      : undefined);
  const commandReasoning =
    overrides.reasoning === undefined ? undefined : selectReasoningVariant(overrides.reasoning);
  const reasoning =
    commandReasoning ??
    (savedVariant === undefined
      ? legacyReasoningSelection(legacyReasoningEffort)
      : selectReasoningVariant(savedVariant));
  const warnings = [...loadedPreferences.warnings];
  if (route?.reason === "same-family" || route?.reason === "family-unknown") {
    warnings.push(
      `No known cross-family reviewer for ${route.author}. Using ${model.requestedModel} (${route.reason}).`,
    );
  }
  if (legacyModel !== undefined) {
    warnings.push(formatLegacyModelWarning(legacyModel, model.requestedModel));
  }
  if (legacyReasoningEffort !== undefined) {
    warnings.push(
      formatLegacyReasoningWarning(backend, legacyReasoningEffort, commandReasoning, savedVariant),
    );
  }
  if (loaded.diagnostics.some((diagnostic) => diagnostic.kind === "generated-test-excludes")) {
    warnings.push(
      'DiffOwl now reviews test files. The exclude list in .diffowl.yml is the one older versions generated, so its test patterns are ignored. Remove exclude from .diffowl.yml to use the current defaults. To keep skipping tests, replace those patterns with "**/*.{test,spec}.*".',
    );
  }
  if (
    reasoning.kind === "variant" &&
    reasoning.value === "max" &&
    loaded.config.timeout <= MAX_REASONING_TIMEOUT_WARNING_SECONDS
  ) {
    warnings.push(
      `Maximum reasoning can exceed the configured ${loaded.config.timeout}-second review timeout. The review will still stop at that deadline. Increase \`timeout\` in \`.diffowl.yml\` if you want to allow a longer quality-first review.`,
    );
  }
  return {
    config: loaded.config,
    reasoning,
    selection,
    route,
    warnings,
  };
}

function resolveReviewModel(input: {
  backend: ReviewBackend;
  commandModel: string | undefined;
  environmentModel: string | undefined;
  legacyModel: string | undefined;
  savedSelection: SavedModelSelection | undefined;
  savedSource: "local" | "legacy";
}): ResolvedReviewModel {
  if (input.commandModel !== undefined) {
    return {
      requestedModel: parseBackendModel(input.backend, input.commandModel),
      source: "command",
    };
  }
  if (input.environmentModel !== undefined) {
    return {
      requestedModel: parseBackendModel(input.backend, input.environmentModel),
      source: "environment",
    };
  }
  if (input.savedSelection === undefined) {
    throw new MissingModelError(input.backend, input.legacyModel);
  }
  return {
    requestedModel: parseBackendModel(input.backend, input.savedSelection.model),
    source: input.savedSource,
  };
}

function legacyReasoningSelection(effort: ReasoningVariant | undefined): ReasoningSelection {
  if (effort === undefined || effort === "auto") return BACKEND_DEFAULT_REASONING;
  return selectReasoningVariant(effort);
}

async function loadExplicitReviewPreferences(): Promise<{
  preferences: ReviewPreferences;
  warnings: string[];
}> {
  try {
    return { preferences: await loadReviewPreferences(), warnings: [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      preferences: { kind: "none", models: [] },
      warnings: [
        `Invalid .diffowl/preferences.yml was ignored because backend and model were selected outside the preferences file. Saved reasoning was not applied. Fix or remove the preferences file. ${message}`,
      ],
    };
  }
}

export function resolveReviewBackendPreference(
  preferences: ReviewPreferences,
  directBackend?: ReviewBackend,
): ResolvedReviewBackendPreference {
  if (directBackend !== undefined) {
    return { backend: directBackend, source: "command" };
  }
  switch (preferences.kind) {
    case "legacy":
      return { backend: "opencode", source: "legacy" };
    case "current":
      return preferences.selectedBackend === undefined
        ? { backend: "opencode", source: "default" }
        : { backend: preferences.selectedBackend, source: "local" };
    case "none":
      return { backend: "opencode", source: "default" };
  }
}

function formatLegacyReasoningWarning(
  backend: ReviewBackend,
  effort: ReasoningVariant,
  commandReasoning: ReasoningSelection | undefined,
  savedReasoningVariant?: string,
): string {
  if (backend === "cursor") {
    return "Cursor does not support reasoning overrides. Remove the deprecated reasoning block from .diffowl.yml; select Cursor with `diffowl backend cursor`, then clear its local override with `diffowl reasoning --reset` and omit --reasoning.";
  }
  if (commandReasoning?.kind === "variant") {
    return `Deprecated .diffowl.yml reasoning.effort "${effort}" is ignored because this review uses --reasoning "${commandReasoning.value}". Remove the deprecated reasoning block from .diffowl.yml.`;
  }
  if (savedReasoningVariant !== undefined) {
    return `Deprecated .diffowl.yml reasoning.effort "${effort}" is ignored because the selected model already uses reasoning.variant "${savedReasoningVariant}" from .diffowl/preferences.yml. Remove only the deprecated reasoning block from .diffowl.yml; run \`diffowl reasoning --reset\` only if you want the backend default.`;
  }
  if (effort === "auto") {
    return 'Deprecated .diffowl.yml reasoning.effort is "auto" (the backend default). Run `diffowl reasoning --reset` to clear any local override in .diffowl/preferences.yml, then remove the deprecated reasoning block from .diffowl.yml.';
  }
  return `Deprecated .diffowl.yml reasoning.effort "${effort}". Run \`diffowl reasoning ${effort}\` to save it in .diffowl/preferences.yml, then remove the deprecated reasoning block from .diffowl.yml.`;
}

function formatLegacyModelWarning(legacyModel: string, selectedModel: string): string {
  if (legacyModel === selectedModel) {
    return `Deprecated .diffowl.yml model "${legacyModel}" is no longer read. This review selected the same model from another source, so remove model from .diffowl.yml.`;
  }
  return `Deprecated .diffowl.yml model "${legacyModel}" is ignored; this review uses "${selectedModel}". To keep the legacy value as your OpenCode preference, run \`diffowl backend opencode\` and then \`diffowl model ${legacyModel}\`; then remove model from .diffowl.yml.`;
}
