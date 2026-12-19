import { performance } from "node:perf_hooks";
import { ReviewCancelledError } from "../review/errors.js";
import { isModelLine } from "../review/model-lines.js";
import { formatReasoningVariantGuidance } from "../review/reasoning.js";
import {
  findCodexModel,
  formatAmbiguousCodexModelWarning,
  formatMissingCodexModelWarning,
  resolveCodexModelAlias,
  type ModelListParams,
} from "./model-availability.js";
import { CodexTimeoutError, codexProtocolError } from "./errors.js";
import { isRecord, isText, type CodexJsonObject, type CodexJsonValue } from "./types.js";

export type CodexModelResolution = {
  model: string;
  variant: string | undefined;
  warning?: string;
};

export type ResolveCodexModelInput = {
  model: string;
  variant?: string;
  deadline: number;
  events: string[];
  signal?: AbortSignal;
  requestModelList: (
    params: ModelListParams,
    deadline: number,
    signal?: AbortSignal,
  ) => Promise<CodexJsonValue | undefined>;
};

const REASONING_VARIANT_VALIDATION_TIMEOUT_MS = 1_000;

export async function resolveCodexModelCapabilities(
  input: ResolveCodexModelInput,
): Promise<CodexModelResolution> {
  let modelId = input.model;
  let model: CodexJsonObject | null = null;
  if (isModelLine(input.model)) {
    let resolution: Awaited<ReturnType<typeof resolveCodexModelAlias>>;
    try {
      resolution = await resolveCodexModelAlias(input.model, (params) =>
        requestCodexModels(input, params, input.deadline),
      );
    } catch (error) {
      if (error instanceof ReviewCancelledError || error instanceof CodexTimeoutError) throw error;
      throw new Error(formatMissingCodexModelWarning(input.model), { cause: error });
    }
    if (resolution.kind !== "resolved") {
      throw new Error(
        resolution.kind === "ambiguous"
          ? formatAmbiguousCodexModelWarning(input.model)
          : formatMissingCodexModelWarning(input.model),
      );
    }
    modelId = resolution.model;
    model = resolution.entry;
  }
  if (input.variant === undefined) return { model: modelId, variant: undefined };

  const validationDeadline = Math.min(
    input.deadline,
    performance.now() + REASONING_VARIANT_VALIDATION_TIMEOUT_MS,
  );
  try {
    model ??= await findCodexModel(input.model, (params) =>
      requestCodexModels(input, params, validationDeadline),
    );
    if (model === null) {
      return {
        model: modelId,
        variant: input.variant,
        warning: formatMissingCodexModelWarning(input.model),
      };
    }
    const supportedVariants = parseSupportedReasoningEfforts(model);
    if (supportedVariants.includes(input.variant)) {
      return { model: modelId, variant: input.variant };
    }
    return {
      model: modelId,
      variant: undefined,
      warning: `Codex model "${modelId}" does not advertise reasoning variant "${input.variant}"; continuing with backend default. ${formatReasoningVariantGuidance(supportedVariants)}`,
    };
  } catch (error) {
    if (error instanceof ReviewCancelledError) throw error;
    if (
      error instanceof CodexTimeoutError &&
      (validationDeadline === input.deadline || performance.now() >= input.deadline)
    ) {
      throw error;
    }
    return {
      model: modelId,
      variant: input.variant,
      warning: `Codex model "${modelId}" reasoning variant validation was unavailable; forwarding requested variant "${input.variant}" unchanged. If Codex rejects it, remove the one-review \`--reasoning\` override or run \`diffowl reasoning --reset\` to clear the saved preference.`,
    };
  }
}

async function requestCodexModels(
  input: ResolveCodexModelInput,
  params: ModelListParams,
  deadline: number,
): Promise<CodexJsonValue | undefined> {
  input.events.push("sent:model/list");
  const response = await input.requestModelList(params, deadline, input.signal);
  input.events.push("received:model/list");
  return response;
}

function parseSupportedReasoningEfforts(model: CodexJsonObject): string[] {
  const rawVariants = model["supportedReasoningEfforts"];
  if (!Array.isArray(rawVariants)) {
    throw codexProtocolError("model/list.supportedReasoningEfforts");
  }
  return rawVariants.flatMap((candidate, index) => {
    if (!isRecord(candidate)) {
      throw codexProtocolError(`model/list.supportedReasoningEfforts[${index}] must be an object`);
    }
    const effort = candidate["reasoningEffort"];
    if (!isText(effort)) {
      throw codexProtocolError(`model/list.supportedReasoningEfforts[${index}].reasoningEffort`);
    }
    return effort === "" ? [] : [effort];
  });
}
