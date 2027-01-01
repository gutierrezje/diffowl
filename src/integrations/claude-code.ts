import { join, resolve } from "node:path";
import { z } from "zod";
import { getHookCommand } from "../git/hooks.js";
import {
  childArray,
  childObject,
  JsonArraySchema,
  JsonValueSchema,
  readSettings,
  writeSettings,
  type JsonArray,
  type JsonValue,
} from "./settings-file.js";

/**
 * Claude Code integration adapter.
 *
 * Everything Claude-specific — the settings path, the hook schema, the matcher, the managed
 * identity, and the merge — lives here (D-19). The CLI only selects a client and delegates, and
 * the finding computation it invokes stays client-neutral.
 */

/**
 * Stable managed identity for the installed entry (D-14). Absolute executable paths are not:
 * D-15 pins them, so they differ per machine and can change when Node is upgraded. Matching the
 * argument suffix also lets an equivalent hand-written DiffOwl entry be adopted and updated.
 */
export const CLAUDE_HOOK_ARGS_SIGNATURE = ["findings", "summary", "--format", "text"] as const;

const SESSION_START_MATCHER = "startup|resume";

/**
 * Claude's hook timeout is expressed in seconds. This is only an external backstop; the short
 * internal bound on the summary query is owned separately (D-17).
 */
const HOOK_TIMEOUT_SECONDS = 5;

const ClaudeSessionStartGroupSchema = z
  .object({ hooks: JsonArraySchema })
  .catchall(JsonValueSchema);
const ClaudeHookCandidateSchema = z.object({ args: JsonArraySchema }).catchall(JsonValueSchema);

type HookCommand = Awaited<ReturnType<typeof getHookCommand>>;
type ClaudeSessionStartGroup = z.output<typeof ClaudeSessionStartGroupSchema>;

export interface ClaudeSessionStartEntry {
  type: "command";
  command: string;
  args: string[];
  timeout: number;
}

export interface ClaudeCodeHookInstallResult {
  settingsPath: string;
  action: "installed" | "updated";
}

/**
 * Build the SessionStart hook in Claude's direct exec form: the pinned Node executable is the
 * command and the pinned CLI path is the first argument (D-15). No shell parses these values, so
 * spaces and quotes stay literal argv data on every platform. This form has no fallback, so
 * `getHookCommand` replaces versioned Homebrew paths, which an upgrade deletes.
 */
export function buildClaudeSessionStartEntry(command: HookCommand): ClaudeSessionStartEntry {
  return {
    type: "command",
    command: command.node,
    args: [command.cli, ...CLAUDE_HOOK_ARGS_SIGNATURE],
    timeout: HOOK_TIMEOUT_SECONDS,
  };
}

/**
 * Merge the DiffOwl SessionStart entry into the project's `.claude/settings.json` (D-14). Never
 * the user-global file and never `settings.local.json`: the findings live in this repo, so the
 * hook belongs to this repo. The file is user-owned and hand-editable, so this is an idempotent
 * merge that fails closed — malformed input is rejected before anything is written.
 */
export async function installClaudeCodeHook(
  cwd: string = process.cwd(),
): Promise<ClaudeCodeHookInstallResult> {
  const settingsPath = join(resolve(cwd), ".claude", "settings.json");
  const settings = await readSettings(settingsPath);
  const hooks = childObject(settings, "hooks", settingsPath);
  const sessionStart = childArray(hooks, "SessionStart", settingsPath);

  const entry = buildClaudeSessionStartEntry(await getHookCommand());
  const action = reconcileManagedEntries(sessionStart, JsonValueSchema.parse(entry));

  await writeSettings(settingsPath, settings);
  return { settingsPath, action };
}

/**
 * Converge `SessionStart` on exactly one managed DiffOwl entry, under the canonical matcher.
 *
 * Identity is the argument suffix, so an adopted hand-written entry can be sitting under a narrower
 * matcher than the canonical one (e.g. "startup"). Leaving such an entry in place would leave a
 * hook that silently never fires on resume, so every managed entry is stripped wherever it sits and
 * one canonical entry is placed afterwards. Matcher groups DiffOwl does not recognize are otherwise
 * untouched: unrelated hooks are left alone, and a group is pruned only if removing our entry
 * empties it.
 *
 * Sweeping every group rather than returning at the first match is what makes this idempotent. The
 * previous version stopped at the first managed entry, so a settings file that had accumulated two
 * — a hand-written one plus an installed one, or the residue of an interrupted re-home — kept the
 * duplicate forever, and both entries fired on every session start. Reinstalling is the operation
 * users reach for to fix a broken hook, so it has to converge rather than preserve the mess.
 */
function reconcileManagedEntries(
  sessionStart: JsonArray,
  entry: JsonValue,
): ClaudeCodeHookInstallResult["action"] {
  let existed = false;
  let canonicalGroup: ClaudeSessionStartGroup | null = null;

  // Reverse order so splicing a drained group cannot skip the next one.
  for (let groupIndex = sessionStart.length - 1; groupIndex >= 0; groupIndex--) {
    const parsed = ClaudeSessionStartGroupSchema.safeParse(sessionStart[groupIndex]);
    if (!parsed.success) continue;
    const group = parsed.data;
    const groupHooks = group.hooks;
    sessionStart[groupIndex] = group;

    for (let hookIndex = groupHooks.length - 1; hookIndex >= 0; hookIndex--) {
      const hook = groupHooks[hookIndex];
      if (hook === undefined || !isManagedEntry(hook)) continue;
      groupHooks.splice(hookIndex, 1);
      existed = true;
    }

    if (groupHooks.length === 0) {
      sessionStart.splice(groupIndex, 1);
      continue;
    }
    // Assigned on the way down, so the surviving canonical group closest to the top wins and the
    // entry lands where a reader would look for it.
    if (group["matcher"] === SESSION_START_MATCHER) {
      canonicalGroup = group;
    }
  }

  if (canonicalGroup) {
    canonicalGroup.hooks.push(entry);
  } else {
    sessionStart.push({ matcher: SESSION_START_MATCHER, hooks: [entry] });
  }

  return existed ? "updated" : "installed";
}

function isManagedEntry(hook: JsonValue): boolean {
  const parsed = ClaudeHookCandidateSchema.safeParse(hook);
  if (!parsed.success || parsed.data.args.length < CLAUDE_HOOK_ARGS_SIGNATURE.length) return false;
  const args = parsed.data.args;
  const suffix = args.slice(-CLAUDE_HOOK_ARGS_SIGNATURE.length);
  return CLAUDE_HOOK_ARGS_SIGNATURE.every((value, index) => suffix[index] === value);
}
