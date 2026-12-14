import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { getSharedDiffOwlDir } from "./git/state-root.js";
import {
  BackendModelSelectionSchema,
  type BackendModelSelection,
} from "./review/backend-selection.js";

const ReviewersSchema = z.array(BackendModelSelectionSchema).nonempty();

function family(id: string): string {
  const [provider, ...parts] = id.toLowerCase().split("/");
  const name = parts.at(-1) ?? provider ?? "";
  if (/^(gpt|o\d+|codex|astra|openai)(?:[.:-]|$)/.test(name)) return "openai";
  if (/^(claude|opus|sonnet|haiku|anthropic)(?:[.:-]|$)/.test(name)) return "anthropic";
  if (/^(kimi|moonshot)(?:[.:-]|$)/.test(name)) return "moonshot";
  if (/^deepseek(?:[.:-]|$)/.test(name)) return "deepseek";
  if (/^(gemini|google)(?:[.:-]|$)/.test(name)) return "google";
  if (parts.length && provider) return family(provider);
  return "unknown";
}

export function authorFamily(env: NodeJS.ProcessEnv, author?: string): string {
  const explicit = author ?? env["DIFFOWL_AUTHOR"]?.trim();
  if (explicit) return family(explicit.trim());
  const claude = env["CLAUDECODE"] === "1" || !!env["AI_AGENT"]?.startsWith("claude-code_");
  const codex = !!env["CODEX_THREAD_ID"];
  if (claude === codex) return "unknown";
  return claude ? "anthropic" : "openai";
}

export function selectReviewer(reviewers: BackendModelSelection[], author: string) {
  const first = reviewers[0];
  if (!first) return;
  if (author === "unknown") return { candidate: first, author, reason: "author-unknown" };
  const different = reviewers.find(({ model }) => {
    const candidate = family(model);
    return candidate !== "unknown" && candidate !== author;
  });
  if (different) return { candidate: different, author, reason: "cross-family" };
  return {
    candidate: first,
    author,
    reason: family(first.model) === author ? "same-family" : "family-unknown",
  };
}

export async function reviewersPath(): Promise<string> {
  return join(await getSharedDiffOwlDir(), "reviewers.yml");
}

export async function loadReviewers(): Promise<BackendModelSelection[]> {
  const path = await reviewersPath();
  try {
    return ReviewersSchema.parse(parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw new Error(
      `Cannot read ${path}. Fix it or run \`diffowl reviewers --reset\`. ${String(error)}`,
    );
  }
}

export async function saveReviewers(entries: string[]): Promise<BackendModelSelection[]> {
  const path = await reviewersPath();
  if (entries.length === 0) {
    await rm(path, { force: true });
    return [];
  }
  const reviewers = ReviewersSchema.parse(
    entries.map((entry) => {
      const separator = entry.indexOf(":");
      if (separator < 1) throw new Error("Expected backend:model, for example claude:opus");
      return { backend: entry.slice(0, separator), model: entry.slice(separator + 1) };
    }),
  );
  await mkdir(await getSharedDiffOwlDir(), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporaryPath, stringify(reviewers), { mode: 0o600 });
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return reviewers;
}
