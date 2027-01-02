import { z } from "zod";
import { activeSessionModels } from "./integrations/agent-sessions.js";
import { isModelLine } from "./review/model-lines.js";
import {
  BackendModelSelectionSchema,
  reviewBackends,
  type BackendModelSelection,
} from "./review/backend-selection.js";

const ReviewersSchema = z.array(BackendModelSelectionSchema).nonempty();

function family(id: string): string {
  const [provider, ...parts] = id
    .toLowerCase()
    .replace(/\[1m\]$/, "")
    .split("/");
  const name = parts.at(-1) ?? provider ?? "";
  if (/^(gpt|o\d+|codex|astra|luna|sol|terra|openai)(?:[.:-]|$)/.test(name)) return "openai";
  if (/^(claude|opus|sonnet|haiku|fable|opusplan|anthropic)(?:[.:-]|$)/.test(name))
    return "anthropic";
  if (/^(kimi|moonshot)(?:[.:-]|$)/.test(name)) return "moonshot";
  if (/^deepseek(?:[.:-]|$)/.test(name)) return "deepseek";
  if (/^(gemini|google|neon|carbon|helium|hydrogen|argon)(?:[.:-]|$)/.test(name)) return "google";
  if (/^(?:cursor-)?(grok|xai)(?:[.:-]|$)/.test(name)) return "xai";
  if (/^composer(?:[.:-]|$)/.test(name)) return "composer";
  if (/^(glm|zhipu|zhipuai|zai)(?:[.:-]|$)/.test(name)) return "zhipu";
  if (/^qwen(?:[\d.:-]|$)/.test(name)) return "qwen";
  if (/^minimax(?:[.:-]|$)/.test(name)) return "minimax";
  if (parts.length && provider) return family(provider);
  return "unknown";
}

function reviewerFamily({ backend, model }: BackendModelSelection): string {
  const { lineFamily } = reviewBackends[backend];
  return lineFamily && isModelLine(model) ? lineFamily : family(model);
}

export function canRouteReviewer(backend: string | undefined, model: string | undefined) {
  return backend === undefined && model === undefined;
}

/** The family of an author named by a person or saved by DiffOwl. */
export function namedAuthorFamily(author: string): string {
  const resolved = family(author);
  if (resolved !== "unknown" || author.toLowerCase() === "unknown") return resolved;
  return "unrecognized";
}

/** The author's family from `--author`, then `DIFFOWL_AUTHOR`, then the agent session around us. */
export async function authorFamily(env: NodeJS.ProcessEnv, author?: string): Promise<string> {
  const explicit = author?.trim() ?? (env["DIFFOWL_AUTHOR"]?.trim() || undefined);
  if (explicit !== undefined) return namedAuthorFamily(explicit);
  // One agent can start another, and the child inherits its variables. Nothing says which of
  // them wrote the code, so sessions that disagree leave the author unknown.
  const families = new Set(
    (await activeSessionModels(env)).map((model) => (model ? family(model) : "unknown")),
  );
  if (env["CLAUDECODE"] === "1" || env["AI_AGENT"]?.startsWith("claude-code_"))
    families.add("anthropic");
  if (env["CODEX_THREAD_ID"]) families.add("openai");
  const [only = "unknown"] = families;
  return families.size === 1 ? only : "unknown";
}

export function selectReviewer(reviewers: BackendModelSelection[], author: string) {
  const first = reviewers[0];
  if (!first) return;
  if (author === "unrecognized")
    throw new Error(
      "Unrecognized author. Use a known family such as openai or anthropic, or use unknown for the first reviewer.",
    );
  if (author === "unknown") return { candidate: first, author, reason: "author-unknown" };
  const different = reviewers.find((reviewer) => {
    const candidate = reviewerFamily(reviewer);
    return candidate !== "unknown" && candidate !== author;
  });
  if (different) return { candidate: different, author, reason: "cross-family" };
  return {
    candidate: first,
    author,
    reason: reviewerFamily(first) === author ? "same-family" : "family-unknown",
  };
}

export function parseReviewers(entries: string[]): BackendModelSelection[] {
  return ReviewersSchema.parse(
    entries.map((entry) => {
      const separator = entry.indexOf(":");
      if (separator < 1) throw new Error("Expected backend:model, for example claude:opus");
      return { backend: entry.slice(0, separator), model: entry.slice(separator + 1) };
    }),
  );
}
