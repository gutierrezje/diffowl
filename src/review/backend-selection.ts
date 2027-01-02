import { z } from "zod";
import { OpenCodeModelSchema } from "../config.js";
import type { ReviewAssignment } from "./provenance.js";
import type { ReviewExecutor } from "./types.js";
import { reasoningVariant, ReasoningVariantSchema } from "./reasoning.js";

function bareModel(label: string) {
  return z
    .string()
    .trim()
    .min(1, `${label} model must not be empty`)
    .regex(/^[^/\s]+$/, `${label} model must be a bare model id`);
}

interface Backend {
  /** What people type. Stored records use the registry key instead. */
  name: string;
  label: string;
  example: string;
  lineFamily: string | null;
  model: z.ZodString;
  version(): Promise<string | null>;
  create(assignment: ReviewAssignment): Promise<ReviewExecutor>;
}

function modelOptions({ selection, reasoning }: ReviewAssignment) {
  return { model: selection.requestedModel, reasoningVariant: reasoningVariant(reasoning) };
}

// Declaration order is only for display and saving preferences. Reviewer order belongs to the user.
export const reviewBackends = {
  opencode: {
    name: "opencode",
    lineFamily: null,
    label: "OpenCode",
    example: "provider/model",
    model: OpenCodeModelSchema,
    version: async () => (await import("../opencode/server.js")).getInstalledOpencodeVersion(),
    async create(assignment) {
      const { createOpenCodeReviewExecutor } = await import("../opencode/executor.js");
      return createOpenCodeReviewExecutor(assignment);
    },
  },
  codex: {
    name: "codex",
    lineFamily: "openai",
    label: "Codex",
    example: "gpt-5.4",
    model: bareModel("Codex"),
    version: async () => (await import("../codex/runtime.js")).getInstalledCodexVersion(),
    async create(assignment) {
      const { createCodexReviewExecutor } = await import("../codex/executor.js");
      return createCodexReviewExecutor(modelOptions(assignment));
    },
  },
  // Every DiffOwl up to 0.7.0 rejects a key it does not know, in the shared database and in
  // preferences. So the key keeps the backend's first name, which also still works as input.
  cursor: {
    name: "grok-build",
    lineFamily: null,
    label: "Grok Build (Cursor SDK)",
    example: "composer-2.5",
    model: bareModel("Grok Build"),
    version: async () => (await import("../cursor/runtime.js")).getInstalledCursorVersion(),
    async create(assignment) {
      const { createCursorReviewExecutor } = await import("../cursor/executor.js");
      return createCursorReviewExecutor(modelOptions(assignment));
    },
  },
  claude: {
    name: "claude",
    lineFamily: "anthropic",
    label: "Claude",
    example: "sonnet",
    model: bareModel("Claude"),
    version: async () => (await import("../claude/runtime.js")).getInstalledClaudeVersion(),
    async create(assignment) {
      const { createClaudeReviewExecutor } = await import("../claude/executor.js");
      return createClaudeReviewExecutor(modelOptions(assignment));
    },
  },
  antigravity: {
    name: "antigravity",
    lineFamily: null,
    label: "Antigravity",
    example: "gemini-4-neon-high",
    model: bareModel("Antigravity"),
    version: async () =>
      (await import("../antigravity/runtime.js")).getInstalledAntigravityVersion(),
    async create(assignment) {
      const { createAntigravityReviewExecutor } = await import("../antigravity/executor.js");
      return createAntigravityReviewExecutor(modelOptions(assignment));
    },
  },
} satisfies Record<string, Backend>;

export type ReviewBackend = keyof typeof reviewBackends;
export const backendIds =
  // SAFETY: The registry is a closed object literal whose enumerable keys are exactly ReviewBackend.
  Object.keys(reviewBackends) as ReviewBackend[];
export const backendNames = backendIds.map((id) => reviewBackends[id].name);
/** The ID in stored records. Use `ReviewBackendInputSchema` for anything a person can write. */
export const ReviewBackendSchema = z.enum(backendIds);
export const ReviewBackendInputSchema = z
  .string()
  .transform((value) => backendIds.find((id) => reviewBackends[id].name === value) ?? value)
  .pipe(
    z.enum(backendIds, { error: `Invalid option: expected one of ${backendNames.join(", ")}` }),
  );
// Stored reviews can say "legacy", which DiffOwl 0.6 and earlier recorded for a model-only file.
export const BackendPreferenceSourceSchema = z.enum(["command", "local", "legacy", "default"]);
export const ModelPreferenceSourceSchema = z.enum(["command", "environment", "local", "legacy"]);
export const ReviewPreferenceSourceSchema = z
  .object({
    backend: BackendPreferenceSourceSchema,
    model: ModelPreferenceSourceSchema,
  })
  .strict();

export const BackendModelSelectionSchema = z
  .strictObject({
    backend: ReviewBackendInputSchema,
    model: z.string().trim(),
    reasoning: z.strictObject({ variant: ReasoningVariantSchema }).optional(),
  })
  .superRefine(({ backend, model }, context) => {
    const result = reviewBackends[backend].model.safeParse(model);
    if (!result.success) {
      for (const issue of result.error.issues) {
        context.addIssue({ code: "custom", path: ["model"], message: issue.message });
      }
    }
  });

export type BackendModelSelection = z.output<typeof BackendModelSelectionSchema>;
export type BackendPreferenceSource = z.output<typeof BackendPreferenceSourceSchema>;
export type ModelPreferenceSource = z.output<typeof ModelPreferenceSourceSchema>;

export type ReviewSelection = {
  backend: ReviewBackend;
  requestedModel: string;
  source: z.output<typeof ReviewPreferenceSourceSchema>;
};

export function parseReviewBackend(value: string): ReviewBackend {
  return ReviewBackendInputSchema.parse(value);
}

export function parseBackendModel(backend: ReviewBackend, value: string): string {
  return reviewBackends[backend].model.parse(value);
}

export function formatReviewBackend(backend: ReviewBackend): string {
  return reviewBackends[backend].label;
}

/** A reviewer as people write it in `diffowl reviewers`. */
export function formatReviewer(backend: ReviewBackend, model: string): string {
  return `${reviewBackends[backend].name}:${model}`;
}
