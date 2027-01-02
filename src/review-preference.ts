import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { execa, ExecaError } from "execa";
import { parse, stringify } from "yaml";
import { z, ZodError } from "zod";
import { ensureDiffOwlDir, OpenCodeModelSchema } from "./config.js";
import { childEnvironment, disposableCheckoutGit } from "./git/environment.js";
import { getSharedDiffOwlDir } from "./git/state-root.js";
import {
  backendIds,
  BackendModelSelectionSchema,
  formatReviewBackend,
  parseBackendModel,
  reviewBackends,
  ReviewBackendInputSchema,
  type BackendModelSelection,
  type ReviewBackend,
} from "./review/backend-selection.js";
import { parseReasoningVariant } from "./review/reasoning.js";

const PREFERENCES_FILENAME = "preferences.yml";
// DiffOwl 0.6 kept the reviewer list in its own file beside the current preferences.
const EARLIER_REVIEWERS_FILENAME = "reviewers.yml";
const ModelOnlyFileSchema = z.object({ model: OpenCodeModelSchema }).strict();
const ReviewersSchema = z.array(BackendModelSelectionSchema);
const PublishSectionSchema = z.object({
  auto: z.boolean().default(false),
  include_findings: z.boolean().default(false),
});
const PreferenceFileSchema = z
  .object({
    backend: ReviewBackendInputSchema.optional(),
    models: z.array(BackendModelSelectionSchema).default([]),
    reviewers: ReviewersSchema.optional(),
    // Reviews load this file too. A bad section turns publishing choices off and stops no review.
    publish: PublishSectionSchema.optional().catch(undefined),
  })
  .strict()
  .superRefine((preference, context) => {
    const seen = new Set<ReviewBackend>();
    for (const [index, selection] of preference.models.entries()) {
      if (seen.has(selection.backend)) {
        context.addIssue({
          code: "custom",
          message: `duplicate ${reviewBackends[selection.backend].name} model preference`,
          path: ["models", index, "backend"],
        });
      }
      seen.add(selection.backend);
    }
  });

export type ReviewPreferences = {
  selectedBackend?: ReviewBackend;
  /** One saved model per backend, for manual selection. */
  models: BackendModelSelection[];
  /** Automatic selection candidates in preference order. Empty turns automatic selection off. */
  reviewers: BackendModelSelection[];
  /** Absent until a choice is turned on. */
  publish?: PublishPreferences;
};

export interface PublishPreferences {
  /** Keep the pull request comment current without running `diffowl publish`. */
  auto: boolean;
  /** Describe findings that are not fixed, as `--include-findings` does for one run. */
  includeFindings: boolean;
}

type Checkout = { directory: string; disposableDirectory?: boolean };

export async function loadReviewPreferences(): Promise<ReviewPreferences> {
  const path = await getReviewPreferencesPath();
  return (await readPreferences(path)) ?? (await importEarlierPreferences(path));
}

export async function saveReviewBackendPreference(backend: ReviewBackend): Promise<string> {
  const current = await loadReviewPreferences();
  current.selectedBackend = backend;
  return saveReviewPreferences(current);
}

export async function resetReviewBackendPreference(): Promise<void> {
  const current = await loadReviewPreferences();
  delete current.selectedBackend;
  await saveReviewPreferences(current);
}

export async function saveReviewBackendModel(
  backend: ReviewBackend,
  model: string,
): Promise<string> {
  const parsedModel = parseBackendModel(backend, model);
  const current = await loadReviewPreferences();
  const previous = current.models.find((selection) => selection.backend === backend);
  const nextSelection =
    previous?.model === parsedModel ? previous : { backend, model: parsedModel };
  current.models = [
    ...current.models.filter((selection) => selection.backend !== backend),
    nextSelection,
  ];
  return saveReviewPreferences(current);
}

export async function resetReviewBackendModel(backend: ReviewBackend): Promise<void> {
  const current = await loadReviewPreferences();
  current.models = current.models.filter((selection) => selection.backend !== backend);
  await saveReviewPreferences(current);
}

export async function saveReviewBackendReasoning(
  backend: ReviewBackend,
  variant: string,
): Promise<string> {
  const parsedVariant = parseReasoningVariant(variant);
  const current = await loadReviewPreferences();
  const selection = current.models.find((candidate) => candidate.backend === backend);
  if (selection === undefined) {
    throw new Error(
      `No ${formatReviewBackend(backend)} model selected. Run \`diffowl model <${
        backend === "opencode" ? "provider/model" : "model-id"
      }>\` first.`,
    );
  }

  current.models = current.models.map((candidate) => {
    if (candidate.backend !== backend) return candidate;
    return { ...candidate, reasoning: { variant: parsedVariant } };
  });
  return saveReviewPreferences(current);
}

export async function resetReviewBackendReasoning(backend: ReviewBackend): Promise<void> {
  const current = await loadReviewPreferences();
  current.models = current.models.map((candidate) => {
    if (candidate.backend !== backend) return candidate;
    const { reasoning: _reasoning, ...withoutReasoning } = candidate;
    return withoutReasoning;
  });
  await saveReviewPreferences(current);
}

export async function saveReviewers(reviewers: BackendModelSelection[]): Promise<void> {
  const current = await loadReviewPreferences();
  await saveReviewPreferences({ ...current, reviewers });
}

export async function loadPublishPreferences(): Promise<PublishPreferences> {
  return (await loadReviewPreferences()).publish ?? { auto: false, includeFindings: false };
}

export async function savePublishPreferences(change: Partial<PublishPreferences>): Promise<void> {
  const current = await loadReviewPreferences();
  const publish = { auto: false, includeFindings: false, ...current.publish, ...change };
  await saveReviewPreferences({ ...current, publish });
}

/**
 * Preferences live in Git's common directory, which linked worktrees share and no checkout can
 * write. A branch must never be able to opt a clone into another provider.
 */
export async function getReviewPreferencesPath(
  checkout?: Checkout,
  signal?: AbortSignal,
): Promise<string> {
  const git = checkout?.disposableDirectory
    ? disposableCheckoutGit(checkout.directory)
    : { cwd: checkout?.directory ?? process.cwd() };
  try {
    const { stdout } = await execa("git", ["rev-parse", "--git-common-dir"], {
      ...git,
      // `isOutsideRepository` reads Git's message.
      env: { ...("env" in git && git.env), LC_ALL: "C" },
      ...(signal && { cancelSignal: signal, forceKillAfterDelay: 100 }),
    });
    return resolve(git.cwd, stdout, "diffowl", PREFERENCES_FILENAME);
  } catch (error) {
    signal?.throwIfAborted();
    // Preferences can be chosen before `git init`. The next load after it imports them.
    if (!checkout && error instanceof ExecaError && isOutsideRepository(error)) {
      return getEarlierPreferencesPath();
    }
    throw error;
  }
}

/** Other failures, such as an ownership refusal, mean the repository's own file is out of reach. */
function isOutsideRepository(error: ExecaError): boolean {
  return error.code === "ENOENT" || /not a git repository \(or any/.test(error.message);
}

/** Every file that could change the next load, including the ones it would import. */
export async function getReviewPreferenceSources(
  checkout: Checkout & { sharedStateDirectory?: string },
  signal: AbortSignal,
): Promise<string[]> {
  const path = await getReviewPreferencesPath(checkout, signal);
  const sources = [path, join(dirname(path), EARLIER_REVIEWERS_FILENAME)];
  if (checkout.sharedStateDirectory) {
    sources.push(join(checkout.sharedStateDirectory, PREFERENCES_FILENAME));
  }
  return sources;
}

async function getEarlierPreferencesPath(): Promise<string> {
  return join(await getSharedDiffOwlDir(), PREFERENCES_FILENAME);
}

/** Moves the files DiffOwl 0.6 and earlier wrote into `path`, which must not exist yet. */
async function importEarlierPreferences(path: string): Promise<ReviewPreferences> {
  const preferencesPath = await getEarlierPreferencesPath();
  // Outside a Git repository there is only one location.
  if (preferencesPath === path) return { models: [], reviewers: [] };
  const reviewersPath = join(dirname(path), EARLIER_REVIEWERS_FILENAME);
  const earlier =
    existsSync(preferencesPath) && (await isOwnedByUser(preferencesPath))
      ? await readPreferences(preferencesPath)
      : undefined;
  const reviewers = await readExisting(reviewersPath, (text) => ReviewersSchema.parse(parse(text)));
  // Another process may have finished this import and removed those files while they were read.
  const imported = await readPreferences(path);
  if (imported) return imported;

  const preferences = { models: [], ...earlier, reviewers: reviewers ?? earlier?.reviewers ?? [] };
  if (!earlier && !reviewers) return preferences;
  try {
    await writePreferences(path, preferences);
    if (earlier) await rm(preferencesPath, { force: true });
    await rm(reviewersPath, { force: true });
  } catch (error) {
    // Agent sandboxes can make the Git directory read-only. The earlier files still answer.
    if (!(error instanceof Error && isWriteDenied(error))) throw error;
  }
  return preferences;
}

/** The earlier location is in the working tree, where a branch can supply a file or a link. */
async function isOwnedByUser(path: string): Promise<boolean> {
  const directory = dirname(path);
  if ((await realpath(directory)) !== directory) return false;
  // Inherited Git bindings can name another worktree, whose index says nothing about this file.
  const git = { cwd: directory, ...childEnvironment("none") };
  const { stdout } = await execa("git", ["rev-parse", "--is-inside-git-dir", "--show-prefix"], git);
  const [insideGitDir, prefix = ""] = stdout.split("\n");
  if (insideGitDir === "true") return true;
  // Ignore case: on a case-insensitive disk, a differently cased tracked file is this file.
  const pathspec = `:(top,literal,icase)${prefix}${PREFERENCES_FILENAME}`;
  const tracked = await execa("git", ["--no-literal-pathspecs", "ls-files", "--", pathspec], git);
  return tracked.stdout === "";
}

async function readPreferences(path: string): Promise<ReviewPreferences | undefined> {
  return readExisting(path, (text) => {
    const value: unknown = parse(text);
    const modelOnly = ModelOnlyFileSchema.safeParse(value);
    if (modelOnly.success) {
      return {
        selectedBackend: "opencode",
        models: [{ backend: "opencode", model: modelOnly.data.model }],
        reviewers: [],
      };
    }
    const { backend, models, reviewers = [], publish } = PreferenceFileSchema.parse(value);
    const preferences: ReviewPreferences = { models: canonicalizeModels(models), reviewers };
    if (backend !== undefined) preferences.selectedBackend = backend;
    if (publish) {
      preferences.publish = { auto: publish.auto, includeFindings: publish.include_findings };
    }
    return preferences;
  });
}

async function readExisting<T>(
  path: string,
  parseText: (text: string) => T,
): Promise<T | undefined> {
  try {
    return parseText(await readFile(path, "utf8"));
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (isMissingFile(failure)) return undefined;
    throw preferenceError(path, failure);
  }
}

async function saveReviewPreferences(preferences: ReviewPreferences): Promise<string> {
  const path = await getReviewPreferencesPath();
  await writePreferences(path, preferences);
  return path;
}

/** Writes even empty preferences: without the file, the next load would import earlier ones. */
async function writePreferences(path: string, preferences: ReviewPreferences): Promise<void> {
  const file: z.input<typeof PreferenceFileSchema> = {
    models: canonicalizeModels(preferences.models),
  };
  if (preferences.selectedBackend !== undefined) file.backend = preferences.selectedBackend;
  if (preferences.reviewers.length > 0) file.reviewers = preferences.reviewers;
  // Versions that lack this section reject the whole file, so write it only while it says something.
  if (preferences.publish?.auto || preferences.publish?.includeFindings) {
    const { auto, includeFindings } = preferences.publish;
    file.publish = { auto, include_findings: includeFindings };
  }
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  await ensureDiffOwlDir(dirname(path));
  try {
    await writeFile(temporaryPath, stringify(PreferenceFileSchema.parse(file)), { mode: 0o600 });
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

function canonicalizeModels(models: BackendModelSelection[]): BackendModelSelection[] {
  return [...models].sort(
    (left, right) => backendIds.indexOf(left.backend) - backendIds.indexOf(right.backend),
  );
}

function preferenceError(path: string, error: Error): Error {
  const message =
    error instanceof ZodError
      ? error.issues
          .map((issue) => `${issue.path.join(".") || "preferences"}: ${issue.message}`)
          .join("; ")
      : error.message;
  return new Error(`Failed to load ${path}: ${message}. Fix or remove the file.`);
}

function isMissingFile(error: Error): boolean {
  return "code" in error && error.code === "ENOENT";
}

function isWriteDenied(error: Error): boolean {
  return (
    "code" in error && (error.code === "EACCES" || error.code === "EPERM" || error.code === "EROFS")
  );
}
