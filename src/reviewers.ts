import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { execa } from "execa";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { disposableCheckoutGit } from "./git/environment.js";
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
  if (/^(grok|xai)(?:[.:-]|$)/.test(name)) return "xai";
  if (/^composer(?:[.:-]|$)/.test(name)) return "composer";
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

export function authorFamily(env: NodeJS.ProcessEnv, author?: string): string {
  const explicit = author?.trim() ?? (env["DIFFOWL_AUTHOR"]?.trim() || undefined);
  if (explicit !== undefined) {
    const resolved = family(explicit);
    if (resolved !== "unknown" || explicit.toLowerCase() === "unknown") return resolved;
    return "unrecognized";
  }
  const claude = env["CLAUDECODE"] === "1" || !!env["AI_AGENT"]?.startsWith("claude-code_");
  const codex = !!env["CODEX_THREAD_ID"];
  if (claude === codex) return "unknown";
  return claude ? "anthropic" : "openai";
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

export async function reviewersPath(
  checkout?: { directory: string; disposableDirectory?: boolean },
  signal?: AbortSignal,
): Promise<string> {
  // A checkout must never be able to opt a clone into another provider.
  const git = checkout?.disposableDirectory
    ? disposableCheckoutGit(checkout.directory)
    : { cwd: checkout?.directory ?? process.cwd() };
  const { stdout } = await execa("git", ["rev-parse", "--git-common-dir"], {
    ...git,
    ...(signal && { cancelSignal: signal, forceKillAfterDelay: 100 }),
  }).catch((error: Error) => {
    signal?.throwIfAborted();
    throw error;
  });
  return resolve(git.cwd, stdout, "diffowl", "reviewers.yml");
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

export function parseReviewers(entries: string[]): BackendModelSelection[] {
  return ReviewersSchema.parse(
    entries.map((entry) => {
      const separator = entry.indexOf(":");
      if (separator < 1) throw new Error("Expected backend:model, for example claude:opus");
      return { backend: entry.slice(0, separator), model: entry.slice(separator + 1) };
    }),
  );
}

export async function saveReviewers(reviewers: BackendModelSelection[]): Promise<void> {
  const path = await reviewersPath();
  if (reviewers.length === 0) {
    await rm(path, { force: true });
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporaryPath, stringify(reviewers), { mode: 0o600 });
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}
