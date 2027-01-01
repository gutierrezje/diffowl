import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installClaudeCodeHook } from "./claude-code.js";

export const AGENT_PATH_INSTRUCTION_START = "<!-- DIFFOWL:AGENT-PATH:START -->";
export const AGENT_PATH_INSTRUCTION_END = "<!-- DIFFOWL:AGENT-PATH:END -->";

export const AGENT_PATH_INSTRUCTION = [
  "## DiffOwl",
  "",
  "Before declaring completion, handing off, or opening a pull request, run `diffowl readiness --base <base-ref> --format json` for the intended branch base (omit --base only when the local default branch is intended). Preserve the process exit status and JSON. Keep the intended base ref on re-queries, and pass the same --depth as the reviews when explicitly selected. This read-only query never starts a review. Re-query immediately before launching any review. Follow its `next_action`:",
  "",
  "- `wait`: wait for the existing queued/running review, then re-query. Do not launch a duplicate review.",
  "- `review-branch`: repair any reported input-coverage problem before retrying; do not repeat an unchanged review that cannot establish coverage. Report an unresolved diagnostic as blocked. Run one `diffowl review --base <base_commit>` using the returned target; first confirm HEAD still equals `target.head_commit` and the checkout is clean.",
  "- `review-uncovered-change`: review only `coverage.uncovered_commits` with `diffowl review --commit <sha>` from the handoff checkout; DiffOwl reviews each commit in its own disposable checkout. Preserve the checkpoint and existing repair coverage; re-query before each review.",
  "- `disposition-findings`: inspect each ID in `blocking_findings` with `diffowl findings show <id> --review <review_id> --format json`, using the `review_id` from the same entry. Verify the concern on this branch. Reopen deferred findings with a reason before fixing or dismissing them. Use `--actor agent` for each decision, `--note` and `--verified-by` for fixes, and `--reason` for dismissals or deferrals. Commit a fix before recording it. Deferral still blocks. For an open or deferred finding, use `diffowl findings verify-pre-existing <id> --base <base-ref> --evidence <path> --actor agent` only after tracking it and reproducing the same failure on the merge base and HEAD. Pass the same `--depth` override to verification if readiness used one. Report untracked or missing IDs as blockers. Never infer a fix from a later omission.",
  "- `commit-or-restore`: handle only authorized local changes, preserving unrelated work, then re-query. If commit or restore authority is missing, report that blocker.",
  "- `inspect-failure` or `repair-dependency`: inspect the failure/diagnostic, repair within scope, then re-query before retrying the exact missing review. Report unresolved failures as blocked.",
  "- `acknowledge-policy-change`: the branch's `.diffowl.yml` produces a different review policy than the merge base's (`policy_change.base_policy_sha256` and `policy_sha256` are the two sides). Never change or loosen review policy (include/exclude, rules, min_confidence, depth, skip_doc_only) to reach readiness, and do not edit, script, or fake the acknowledgement. Stop and tell the user what changed and that they must review it and run themselves in a terminal the exact command in `diagnostic`, `diffowl policy accept --base <target.base_commit>` plus `--depth <depth>` when readiness used `--depth`; it refuses non-interactive callers. Any further policy edit needs a new acknowledgement. If the policy change was not requested, revert it instead.",
  "- `handoff`: only exit 0 with schema_version 1 and result ready is a readiness proof.",
  "",
  "Re-query after code, base/HEAD, policy, review, or finding-state changes and immediately before the final handoff. Exit 1 means not-ready; exit 2, a failed command, malformed JSON, unsupported schema/action, or inconsistent exit/result means no trustworthy proof. Report the exact blocker/diagnostic instead of claiming ready. Use CLI JSON as the authority; do not parse review Markdown or read SQLite to infer readiness. Report the result to a person in one sentence: the result, the reason, and the next step, plus the finding blocker total (open + regressed + deferred + untracked) when it is not zero. Do not paste the JSON unless they ask for it. When another agent or a tool reads the result, attach the JSON unchanged. Report dirty-worktree and operational reasons separately from the blocker total. A proof grants no publishing authority.",
].join("\n");

export type DetectedAgentClients = {
  claude: boolean;
  cursor: boolean;
};

export type AgentPathHookResult =
  | { kind: "claude"; action: "installed" | "updated"; settingsPath: string }
  | { kind: "skipped" };

export type AgentPathInstructionResult =
  | { kind: "created"; path: string }
  | { kind: "updated"; path: string }
  | { kind: "skipped" };

export type AgentPathResult = {
  clients: DetectedAgentClients;
  hook: AgentPathHookResult;
  instruction: AgentPathInstructionResult;
};

type AgentInstructionChange = {
  content: string;
  kind: Extract<AgentPathInstructionResult, { path: string }>["kind"];
};

export type YesNoChoice = { kind: "yes" } | { kind: "no" } | { kind: "invalid" };

export function detectAgentClients(input: {
  projectRoot: string;
  env: NodeJS.Dict<string | undefined>;
}): DetectedAgentClients {
  return {
    claude:
      existsSync(join(input.projectRoot, ".claude")) ||
      existsSync(join(input.projectRoot, "CLAUDE.md")) ||
      envFlagEnabled(input.env["CLAUDECODE"]) ||
      envFlagEnabled(input.env["CLAUDE_CODE"]),
    cursor: existsSync(join(input.projectRoot, ".cursor")),
  };
}

export async function enableAgentPath(input: {
  projectRoot: string;
  env?: NodeJS.Dict<string | undefined>;
  writeInstruction: boolean;
  installHook: boolean;
}): Promise<AgentPathResult> {
  const clients = detectAgentClients({
    projectRoot: input.projectRoot,
    env: input.env ?? {},
  });
  const skippedInstruction: AgentPathInstructionResult = { kind: "skipped" };
  const instruction = input.writeInstruction
    ? await upsertAgentInstruction(input.projectRoot)
    : skippedInstruction;
  if (!input.installHook) {
    return { clients, hook: { kind: "skipped" }, instruction };
  }

  const hook = await installClaudeCodeHook(input.projectRoot);
  return {
    clients,
    hook: { kind: "claude", action: hook.action, settingsPath: hook.settingsPath },
    instruction,
  };
}

export function agentsMarkdownPath(projectRoot: string): string {
  return join(projectRoot, "AGENTS.md");
}

export function agentInstructionExists(projectRoot: string): boolean {
  return existsSync(agentsMarkdownPath(projectRoot));
}

export function defaultWriteInstruction(agentsMarkdownExists: boolean): boolean {
  return !agentsMarkdownExists;
}

export function defaultInstallHook(claudeDetected: boolean): boolean {
  return claudeDetected;
}

export function parseYesNo(answer: string, defaultYes: boolean): YesNoChoice {
  const trimmed = answer.trim().toLowerCase();
  if (trimmed === "") return defaultYes ? { kind: "yes" } : { kind: "no" };
  if (trimmed === "y" || trimmed === "yes") return { kind: "yes" };
  if (trimmed === "n" || trimmed === "no") return { kind: "no" };
  return { kind: "invalid" };
}

export function yesNoPromptSuffix(defaultYes: boolean): "[Y/n]" | "[y/N]" {
  return defaultYes ? "[Y/n]" : "[y/N]";
}

function envFlagEnabled(value: string | undefined): boolean {
  if (value === undefined || value === "") return false;
  const normalized = value.toLowerCase();
  return normalized !== "0" && normalized !== "false";
}

async function upsertAgentInstruction(projectRoot: string): Promise<AgentPathInstructionResult> {
  const path = agentsMarkdownPath(projectRoot);
  const existing = await readOptionalFile(path);
  const next = mergeAgentInstruction(existing);
  await writeFileAtomic(path, next.content);
  return { kind: next.kind, path };
}

function mergeAgentInstruction(existing: string | null): AgentInstructionChange {
  const block = renderInstructionBlock();
  if (existing === null) {
    return { content: block, kind: "created" };
  }
  if (existing.trim() === "") {
    return { content: block, kind: "updated" };
  }

  const start = existing.indexOf(AGENT_PATH_INSTRUCTION_START);
  if (start !== -1) {
    const end = existing.indexOf(AGENT_PATH_INSTRUCTION_END, start);
    const before = existing.slice(0, start);
    const after =
      end === -1 ? "" : existing.slice(end + AGENT_PATH_INSTRUCTION_END.length).replace(/^\n/, "");
    return { content: ensureTrailingNewline(`${before}${block}${after}`), kind: "updated" };
  }

  const prefix = existing.endsWith("\n") ? existing : `${existing}\n`;
  const separated = prefix.endsWith("\n\n") ? prefix : `${prefix}\n`;
  return { content: `${separated}${block}`, kind: "updated" };
}

function renderInstructionBlock(): string {
  return `${AGENT_PATH_INSTRUCTION_START}\n${AGENT_PATH_INSTRUCTION}\n${AGENT_PATH_INSTRUCTION_END}\n`;
}

function ensureTrailingNewline(content: string): string {
  return content.endsWith("\n") ? content : `${content}\n`;
}

async function readOptionalFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if (error instanceof Error && isMissingFileError(error)) return null;
    throw error;
  }
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tempPath, content, "utf-8");
  try {
    await rename(tempPath, path);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

function isMissingFileError(error: Error): boolean {
  return "code" in error && error.code === "ENOENT";
}
