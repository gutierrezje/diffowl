import { lstat, readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "yaml";
import { z, ZodError } from "zod";
import { ReasoningVariantSchema, type ReasoningVariant } from "./review/reasoning.js";

export const OpenCodeModelSchema = z
  .string()
  .trim()
  .min(1, "OpenCode model must not be empty")
  .regex(/^[^/\s]+\/\S+$/, "OpenCode model must use provider/model format");

export const ReviewConfidenceSchema = z.enum(["low", "medium", "high"]);
export const ReviewContextDepthSchema = z.enum(["shallow", "default"]);
export const ReviewFocusSchema = z.enum([
  "correctness",
  "compatibility",
  "error-handling",
  "concurrency",
  "security",
  "performance",
  "data-loss",
  "tests",
  "ui",
  "accessibility",
]);

export type ReviewConfidence = z.output<typeof ReviewConfidenceSchema>;
export type ReviewContextDepth = z.output<typeof ReviewContextDepthSchema>;
export type ReviewFocus = z.output<typeof ReviewFocusSchema>;

/** The `exclude` list saved to `.diffowl.yml` by versions that skipped test files by default. */
const GENERATED_TEST_EXCLUDES = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/*.lock",
  "**/node_modules/**",
  "**/dist/**",
  "**/build/**",
  "**/.git/**",
];

const DEFAULT_CONFIG = {
  server: {
    port: 4096,
    auto_start: true,
  },
  context: {
    depth: ReviewContextDepthSchema.enum.default,
  },
  retention: {
    hook_log_kb: 1024,
    failed_execution_days: 14,
    failed_execution_limit: 200,
  },
  gate: {
    fail_on_findings: false,
  },
  publish: {
    attribution: true,
  },
  timeout: 300, // 5 minutes
  min_confidence: ReviewConfidenceSchema.enum.medium,
  include: ["**/*"],
  exclude: ["**/*.lock", "**/node_modules/**", "**/dist/**", "**/build/**", "**/.git/**"],
  rules: [],
  focus: [],
  skip_doc_only: false,
  verbose: false,
};

export const CONFIG_FILENAME = ".diffowl.yml";

const stringArraySchema = z.array(z.string().trim().min(1));

const ReviewRuleSchema = z.union([
  z.string().trim().min(1),
  z
    .object({
      paths: stringArraySchema.min(1),
      rules: stringArraySchema.min(1),
    })
    .strict(),
]);

export const ReviewFocusListSchema = z
  .array(ReviewFocusSchema)
  .refine((focus) => new Set(focus).size === focus.length, "must not repeat a focus");

export type ReviewRule = z.output<typeof ReviewRuleSchema>;
export type ScopedReviewRule = Exclude<ReviewRule, string>;

export function isScopedReviewRule(rule: ReviewRule): rule is ScopedReviewRule {
  return typeof rule !== "string";
}

export const DiffOwlConfigSchema = z
  .object({
    server: z
      .object({
        port: z.number().int().min(1).max(65535).default(DEFAULT_CONFIG.server.port),
        auto_start: z.boolean().default(DEFAULT_CONFIG.server.auto_start),
      })
      .strict()
      .default(DEFAULT_CONFIG.server),
    context: z
      .object({
        depth: ReviewContextDepthSchema.default(DEFAULT_CONFIG.context.depth),
      })
      .strict()
      .default(DEFAULT_CONFIG.context),
    retention: z
      .object({
        hook_log_kb: z.number().int().nonnegative().default(DEFAULT_CONFIG.retention.hook_log_kb),
        failed_execution_days: z
          .number()
          .int()
          .nonnegative()
          .default(DEFAULT_CONFIG.retention.failed_execution_days),
        failed_execution_limit: z
          .number()
          .int()
          .nonnegative()
          .default(DEFAULT_CONFIG.retention.failed_execution_limit),
      })
      .strict()
      .default(DEFAULT_CONFIG.retention),
    gate: z
      .object({
        fail_on_findings: z.boolean().default(DEFAULT_CONFIG.gate.fail_on_findings),
      })
      .strict()
      .default(DEFAULT_CONFIG.gate),
    publish: z
      .object({
        attribution: z.boolean().default(DEFAULT_CONFIG.publish.attribution),
      })
      .strict()
      .default(DEFAULT_CONFIG.publish),
    timeout: z.number().int().positive().default(DEFAULT_CONFIG.timeout),
    min_confidence: ReviewConfidenceSchema.default(DEFAULT_CONFIG.min_confidence),
    include: stringArraySchema.default(DEFAULT_CONFIG.include),
    exclude: stringArraySchema.default(DEFAULT_CONFIG.exclude),
    rules: z.array(ReviewRuleSchema).default(DEFAULT_CONFIG.rules),
    focus: ReviewFocusListSchema.default(DEFAULT_CONFIG.focus),
    skip_doc_only: z.boolean().default(DEFAULT_CONFIG.skip_doc_only),
    verbose: z.boolean().default(DEFAULT_CONFIG.verbose),
  })
  .strict();

const LegacyProjectConfigInputSchema = DiffOwlConfigSchema.extend({
  model: OpenCodeModelSchema.optional(),
  reasoning: z
    .object({
      effort: ReasoningVariantSchema.optional(),
    })
    .strict()
    .optional(),
}).strict();

export type DiffOwlConfig = z.output<typeof DiffOwlConfigSchema>;
export type ConfigDiagnostic =
  | { kind: "legacy-model"; model: string }
  | { kind: "legacy-reasoning"; effort: ReasoningVariant }
  | { kind: "generated-test-excludes" };
export type LoadedConfig = {
  config: DiffOwlConfig;
  diagnostics: ConfigDiagnostic[];
};

export function parseReviewContextDepth(
  value: Parameters<typeof ReviewContextDepthSchema.parse>[0],
): ReviewContextDepth {
  return ReviewContextDepthSchema.parse(value);
}

function formatZodError(err: ZodError): string {
  return err.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "config";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

function findConfigPath(): string {
  // Look in current directory first, then walk up to the root of the repository, which is where the
  // config belongs when there is none. A config above it belongs to something else, such as the
  // checkout this worktree is nested in. `.git` is a file in a linked worktree.
  let dir = process.cwd();
  while (true) {
    const candidate = join(dir, CONFIG_FILENAME);
    if (existsSync(candidate) || existsSync(join(dir, ".git"))) return candidate;
    const parent = join(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return join(process.cwd(), CONFIG_FILENAME);
}

export async function loadConfig(): Promise<DiffOwlConfig> {
  return (await loadConfigWithDiagnostics()).config;
}

export async function loadConfigFromRoot(root: string): Promise<DiffOwlConfig> {
  return (await loadConfigWithDiagnosticsFromRoot(root)).config;
}

export async function loadConfigWithDiagnostics(): Promise<LoadedConfig> {
  return loadConfigWithDiagnosticsFromRoot(dirname(findConfigPath()));
}

export async function loadConfigWithDiagnosticsFromRoot(root: string): Promise<LoadedConfig> {
  const configPath = join(root, CONFIG_FILENAME);
  if (!existsSync(configPath)) return parseProjectConfig(null, configPath);
  let raw: string;
  try {
    raw = await readFile(configPath, "utf-8");
  } catch (err) {
    throw new Error(
      `Failed to load ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return parseProjectConfig(raw, configPath);
}

/**
 * Parses `.diffowl.yml` content from any source (working tree or a git revision).
 * `null` means the file does not exist and yields the defaults.
 */
export function parseProjectConfig(raw: string | null, source: string): LoadedConfig {
  if (raw === null) return { config: DiffOwlConfigSchema.parse({}), diagnostics: [] };
  try {
    const input = parse(raw) ?? {};
    const legacyInput = LegacyProjectConfigInputSchema.parse(input);
    const { model: legacyModel, reasoning: legacyReasoning, ...projectInput } = legacyInput;
    const config = DiffOwlConfigSchema.parse(projectInput);
    const diagnostics: ConfigDiagnostic[] = [];
    if (legacyReasoning?.effort !== undefined) {
      diagnostics.push({ kind: "legacy-reasoning", effort: legacyReasoning.effort });
    }
    if (legacyModel !== undefined) {
      diagnostics.push({ kind: "legacy-model", model: legacyModel });
    }
    // DiffOwl wrote this list, so it does not show that the project chose to skip tests. Match its
    // exact order: adding the test patterns to the current defaults is a choice, and is honored.
    if (isDeepStrictEqual(config.exclude, GENERATED_TEST_EXCLUDES)) {
      config.exclude = [...DEFAULT_CONFIG.exclude];
      diagnostics.push({ kind: "generated-test-excludes" });
    }
    return { config, diagnostics };
  } catch (err) {
    const message =
      err instanceof ZodError
        ? formatZodError(err)
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(`Failed to load ${source}: ${message}`);
  }
}

export async function saveConfig(config: DiffOwlConfig): Promise<string> {
  const configPath = findConfigPath();
  const projectConfig = DiffOwlConfigSchema.parse(config);
  const content = stringify(projectConfig, { lineWidth: 0 });
  await writeFile(configPath, content, "utf-8");
  return configPath;
}

export function getDiffOwlDir(): string {
  return join(getProjectRoot(), ".diffowl");
}

export function getProjectRoot(): string {
  return dirname(findConfigPath());
}

export const GENERATED_IGNORE_RULES = "*\n";

/**
 * Creates a `.diffowl` directory and keeps its contents out of Git without project ignore rules.
 * The hook script does the same in `hook-installation.ts`.
 */
export async function ensureDiffOwlDir(dir = getDiffOwlDir()): Promise<string> {
  await mkdir(dir, { recursive: true });
  // Callers can keep state elsewhere, and a link can lead anywhere. Ignoring everything there
  // could hide the user's own files.
  if (basename(dir) === ".diffowl" && !(await lstat(dir)).isSymbolicLink()) {
    // An existing file is the user's choice. A failed write only leaves the directory visible to Git.
    await writeFile(join(dir, ".gitignore"), GENERATED_IGNORE_RULES, { flag: "wx" }).catch(
      () => {},
    );
  }
  return dir;
}

export function configExists(): boolean {
  return existsSync(findConfigPath());
}
