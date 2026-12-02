import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { installClaudeCodeHook } from "./claude-code.js";

export const AGENT_PATH_INSTRUCTION_START = "<!-- DIFFOWL:AGENT-PATH:START -->";
export const AGENT_PATH_INSTRUCTION_END = "<!-- DIFFOWL:AGENT-PATH:END -->";

export const AGENT_PATH_INSTRUCTION = [
  "## DiffOwl",
  "",
  "Before declaring completion, handing off, or opening a pull request, run `diffowl readiness --base <base-ref> --format json` for the intended branch base (omit --base only when the local default branch is intended). Preserve the process exit status and JSON. Keep the intended base ref on re-queries, and pass the same --depth as the reviews when explicitly selected. This read-only query never starts a review. Re-query immediately before launching any review. Follow its `next_action`:",
  "",
  "- `wait`: repeat the same readiness command with --wait 60 to wait up to one minute for the existing review. Follow its final JSON and exit status. If it still returns `wait`, work is pending.",
  "- `review-branch`: read the diagnostic first. Confirm the intended base for an empty diff. If the diff is empty at that base or policy skips the entire branch, report the missing checkpoint. A skipped repair can require a full branch review; follow the diagnostic. Repair any collection problem before retrying. Run one `diffowl review --base <base_commit>` using the returned target; first confirm HEAD still equals `target.head_commit` and the checkout is clean.",
  "- `review-uncovered-change`: review only `coverage.uncovered_commits` with `diffowl review --commit <sha>`, each from a clean checkout at that SHA (use a detached linked worktree for historical commits). Preserve the checkpoint and existing repair coverage; re-query from the original handoff checkout before each review.",
  "- `disposition-findings`: use the IDs and statuses in `blocking_findings` for this branch. Inspect each with `diffowl findings show <id> --format json`. Record a verified fix (--verified-by), dismissal, or deferral through `diffowl findings` with evidence and --actor agent. To act on a deferred finding, reopen it with a reason first. Report any untracked blockers separately because they have no lifecycle ID.",
  "- `commit-or-restore`: handle only authorized local changes, preserving unrelated work, then re-query. If commit or restore authority is missing, report that blocker.",
  "- `inspect-failure` or `repair-dependency`: inspect the failure/diagnostic, repair within scope, then re-query before retrying the exact missing review. Report unresolved failures as blocked.",
  "- `acknowledge-policy-change`: the branch's `.diffowl.yml` produces a different review policy than the merge base's (`policy_change.base_policy_sha256` and `policy_sha256` are the two sides). Never change or loosen review policy (include/exclude, rules, min_confidence, depth, skip_doc_only) to reach readiness, and do not edit, script, or fake the acknowledgement. Stop and tell the user what changed and that they must review it and run themselves in a terminal the exact command in `diagnostic`, `diffowl policy accept --base <target.base_commit>` plus `--depth <depth>` when readiness used `--depth`; it refuses non-interactive callers. Any further policy edit needs a new acknowledgement. If the policy change was not requested, revert it instead.",
  "- `handoff`: only exit 0 with schema_version 1 and result ready is a readiness proof. Attach the returned JSON unchanged, including schema_version, target (full base/merge-base/head OIDs), policy_sha256, coverage (checkpoint and repair review IDs, uncovered commits), blockers, result, reason, next_action, exit_code, worktree_clean, and diagnostic.",
  "",
  "Re-query after code, base/HEAD, policy, review, or finding-state changes and immediately before the final handoff. Exit 1 means not-ready; exit 2, a failed command, malformed JSON, unsupported schema/action, or inconsistent exit/result means no trustworthy proof. Report the exact blocker/diagnostic instead of claiming ready. Use CLI JSON as the authority; do not parse review Markdown or read SQLite to infer readiness. When reporting a CLI result, state its finding blocker total (open + regressed + deferred + untracked) separately from the attached JSON. Report dirty-worktree and operational reasons separately from that total. A proof grants no publishing authority.",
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
  | { kind: "current"; path: string }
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
  if (existing === next.content) return { kind: "current", path };
  let destination = path;
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    if (existing === null) {
      throw new Error(
        "AGENTS.md is a dangling symlink. Repair its target, then rerun diffowl init.",
      );
    }
    destination = await realpath(path);
    const withinProject = relative(await realpath(projectRoot), destination);
    if (
      withinProject === ".." ||
      withinProject.startsWith(`..${sep}`) ||
      isAbsolute(withinProject)
    ) {
      throw new Error(
        "AGENTS.md links outside this project. Update the shared instructions manually, or point the link at an in-project file and rerun diffowl init.",
      );
    }
  }
  const mode = existing === null ? undefined : (await stat(destination)).mode;
  await writeFileAtomic(destination, next.content, mode);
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

  const markers = existing
    .split(/\r?\n/)
    .filter((line) => line.includes("<!-- DIFFOWL:AGENT-PATH:"));
  if (markers.length > 0) {
    if (
      markers.length !== 2 ||
      markers[0] !== AGENT_PATH_INSTRUCTION_START ||
      markers[1] !== AGENT_PATH_INSTRUCTION_END
    ) {
      throw new Error(
        `Repair the DiffOwl block in AGENTS.md. Put exactly one ${AGENT_PATH_INSTRUCTION_START} before one ${AGENT_PATH_INSTRUCTION_END}, each on its own line around the managed instructions, then rerun diffowl init.`,
      );
    }
    const start = existing.indexOf(AGENT_PATH_INSTRUCTION_START);
    const end = existing.indexOf(AGENT_PATH_INSTRUCTION_END) + AGENT_PATH_INSTRUCTION_END.length;
    const newline = existing.startsWith("\r\n", start + AGENT_PATH_INSTRUCTION_START.length)
      ? "\r\n"
      : "\n";
    return {
      content:
        existing.slice(0, start) + block.trimEnd().replaceAll("\n", newline) + existing.slice(end),
      kind: "updated",
    };
  }

  const prefix = existing.endsWith("\n") ? existing : `${existing}\n`;
  const separated = prefix.endsWith("\n\n") ? prefix : `${prefix}\n`;
  return { content: `${separated}${block}`, kind: "updated" };
}

function renderInstructionBlock(): string {
  return `${AGENT_PATH_INSTRUCTION_START}\n${AGENT_PATH_INSTRUCTION}\n${AGENT_PATH_INSTRUCTION_END}\n`;
}

async function readOptionalFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if (error instanceof Error && isMissingFileError(error)) return null;
    throw error;
  }
}

async function writeFileAtomic(
  path: string,
  content: string,
  mode: number | undefined,
): Promise<void> {
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tempPath, content, { encoding: "utf-8", mode });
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
