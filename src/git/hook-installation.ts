import {
  access,
  chmod,
  constants,
  mkdir,
  readFile,
  realpath,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";

const HOOK_MARKER = "# diffowl-managed";
const HOOK_END_MARKER = "# end-diffowl";
const HOOK_SHEBANG = "#!/bin/sh";
type HookName = "post-commit" | "pre-push";

type HookTarget =
  | { kind: "git"; hookPath: string }
  | { kind: "husky"; hookPath: string; launcherPath: string; sharedLauncherPath: string };

export type HookInstallResult =
  | { kind: "git"; hookPath: string }
  | { kind: "husky"; hookPath: string; launcherPath: string; bridgeChanged: boolean };

export interface HookStatus {
  installed: boolean;
  stale: boolean;
  /** What to do about a stale hook when reinstalling does not fix it. */
  nextStep?: string;
  reason?: string;
}

export interface HookCommand {
  diffowl: string;
  node: string;
  cli: string;
  pathDirs: string[];
}

export async function installHook(): Promise<HookInstallResult> {
  const installed = await installNamedHook("post-commit");
  // Both sections pin this CLI, so refreshing one alone would leave the other on an older build.
  if (await isHookInstalled("pre-push")) await installPushHook();
  return installed;
}

/** Adds the section that updates a published pull request comment after a push. */
export async function installPushHook(): Promise<HookInstallResult> {
  return installNamedHook("pre-push");
}

async function installNamedHook(name: HookName): Promise<HookInstallResult> {
  const target = await getHookTarget(name);
  const { hookPath } = target;
  const previous = existsSync(hookPath) ? await readFile(hookPath, "utf-8") : undefined;
  if (previous !== undefined && !isShellHook(previous)) {
    throw new Error(
      name === "pre-push"
        ? `Cannot add DiffOwl to ${hookPath}: it is not a shell script, and a broken pre-push hook would block every push.`
        : `Cannot install DiffOwl hook: ${hookPath} is not a shell script. Run \`diffowl hook-run\` from it instead.`,
    );
  }
  // Husky runs its hooks whatever their mode is.
  if (
    name === "pre-push" &&
    target.kind === "git" &&
    previous !== undefined &&
    !(await canExecute(hookPath))
  ) {
    throw new Error(
      `Cannot add DiffOwl to ${hookPath}: Git ignores this hook because it is not executable, and adding DiffOwl would turn it on. Make it executable or remove it first.`,
    );
  }
  await mkdir(dirname(hookPath), { recursive: true });
  const command = await resolveHookCommand(name === "pre-push" ? "gh" : "opencode");
  const hookSection =
    target.kind === "husky" ? generateHuskyManagedSection(name) : generateSection(name, command);

  if (target.kind === "husky") {
    await mkdir(dirname(target.launcherPath), { recursive: true });
    if (existsSync(target.launcherPath)) {
      const existingLauncher = await readFile(target.launcherPath, "utf-8");
      if (!isManagedLauncher(existingLauncher)) {
        throw new Error(
          `Cannot install DiffOwl hook: ${target.launcherPath} exists and is not DiffOwl-managed.`,
        );
      }
    }
    await writeFile(target.launcherPath, generateHookScript(name, command), "utf-8");
    await chmod(target.launcherPath, 0o755);
  }

  let updated: string;
  let hookWasExecutable = false;
  // Preserve non-DiffOwl hook content around the managed section.
  if (previous !== undefined) {
    hookWasExecutable = hasExecutableMode((await stat(hookPath)).mode);
    const base = previous.includes(HOOK_MARKER)
      ? removeManagedSection(previous)
      : previous.trimEnd();
    updated =
      base && !isOnlyShebangs(base)
        ? addSection(name, base, hookSection)
        : `${HOOK_SHEBANG}\n${hookSection}`;
  } else {
    updated = `${HOOK_SHEBANG}\n${hookSection}`;
  }
  const contentChanged = previous !== updated;
  const bridgeChanged = contentChanged || !hookWasExecutable;
  if (contentChanged) {
    await writeFile(hookPath, updated, "utf-8");
  }

  await chmod(hookPath, 0o755);
  return target.kind === "husky"
    ? {
        kind: "husky",
        hookPath,
        launcherPath: target.launcherPath,
        bridgeChanged,
      }
    : { kind: "git", hookPath };
}

/**
 * Git blocks a push when the last command of its pre-push hook fails. A section after the user's
 * own checks would hide their failure, so that one goes first.
 */
function addSection(name: HookName, base: string, section: string): string {
  if (name === "post-commit") return insertManagedSection(base, section);
  const [firstLine = "", ...rest] = base.split("\n");
  return firstLine.startsWith("#!")
    ? `${firstLine}\n${section}${rest.join("\n")}\n`
    : `${section}${base}\n`;
}

export async function uninstallHook(): Promise<boolean> {
  return uninstallNamedHook("post-commit");
}

export async function uninstallPushHook(): Promise<boolean> {
  return uninstallNamedHook("pre-push");
}

async function uninstallNamedHook(name: HookName): Promise<boolean> {
  const target = await getHookTarget(name);
  const { hookPath } = target;
  let removedLauncher = false;
  if (target.kind === "husky" && existsSync(target.launcherPath)) {
    const launcher = await readFile(target.launcherPath, "utf-8");
    if (isManagedLauncher(launcher)) {
      await unlink(target.launcherPath);
      removedLauncher = true;
    }
  }

  // The tracked Husky section also serves teammates, and one in a hooks directory outside this
  // repository serves other repositories. Both do nothing where updates are off.
  if (name === "pre-push" && (target.kind === "husky" || !(await isInRepository(hookPath)))) {
    return removedLauncher;
  }
  if (!existsSync(hookPath)) return removedLauncher;

  const content = await readFile(hookPath, "utf-8");
  if (!content.includes(HOOK_MARKER)) return removedLauncher;

  const cleaned = removeManagedSection(content);
  if (isOnlyShebangs(cleaned) || cleaned === "") {
    await unlink(hookPath);
  } else {
    await writeFile(hookPath, cleaned + "\n", "utf-8");
  }
  return true;
}

export async function isHookInstalled(name: HookName = "post-commit"): Promise<boolean> {
  const target = await getHookTarget(name);
  // The tracked pre-push section can come from a teammate, so only the launcher counts.
  if (target.kind === "husky" && name === "pre-push") return existsSync(target.launcherPath);
  const { hookPath } = target;
  if (!existsSync(hookPath)) return false;
  const content = await readFile(hookPath, "utf-8");
  return content.includes(HOOK_MARKER);
}

export async function checkHookStale(): Promise<HookStatus> {
  let target: HookTarget;
  try {
    target = await getHookTarget("post-commit");
  } catch {
    return { installed: false, stale: false, reason: "Not a git repository" };
  }
  const { hookPath } = target;

  if (!existsSync(hookPath)) {
    return { installed: false, stale: false, reason: "No post-commit hook found" };
  }

  let content: string;
  try {
    content = await readFile(hookPath, "utf-8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { installed: true, stale: false, reason: `Cannot read hook file: ${message}` };
  }

  if (!content.includes(HOOK_MARKER)) {
    return { installed: false, stale: false, reason: "Hook exists but is not diffowl-managed" };
  }

  if (!isShellHook(content)) {
    return {
      installed: true,
      stale: true,
      reason: "The hook is not a shell script, so the DiffOwl section cannot run",
      nextStep:
        "Run `diffowl hook uninstall`, then run `diffowl hook-run` from the hook in its own language.",
    };
  }
  if (finalExitIndex(content.slice(0, content.indexOf(HOOK_MARKER)).split("\n")) !== -1) {
    return { installed: true, stale: true, reason: "The hook exits before the DiffOwl section" };
  }

  let command: HookCommand;
  try {
    command = await resolveHookCommand();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { installed: true, stale: false, reason: `Cannot resolve diffowl command: ${message}` };
  }

  const expected =
    target.kind === "husky"
      ? generateHuskyManagedSection("post-commit")
      : generateManagedSection(command);
  const actual = extractManagedSection(content);

  if (!actual) {
    return { installed: true, stale: true, reason: "Could not extract managed section" };
  }

  if (actual.trim() !== expected.trim()) {
    return {
      installed: true,
      stale: true,
      reason:
        target.kind === "husky"
          ? "Tracked Husky bridge differs from current generator"
          : "Managed section differs from current generator",
    };
  }

  if (target.kind === "husky") {
    // Mirror the bridge: a worktree's own launcher wins over the shared one.
    const launcherPath = existsSync(target.launcherPath)
      ? target.launcherPath
      : target.sharedLauncherPath;
    if (!existsSync(launcherPath)) {
      return { installed: true, stale: true, reason: "Local DiffOwl launcher is missing" };
    }
    // Reinstalling in a linked worktree would fork a local launcher, so point at the main checkout.
    const describe = (problem: string) =>
      launcherPath === target.launcherPath
        ? `Local DiffOwl launcher ${problem}`
        : `Shared DiffOwl launcher ${problem}; run \`diffowl hook install\` in the main checkout`;
    try {
      const launcher = await readFile(launcherPath, "utf-8");
      if (!isManagedLauncher(launcher)) {
        return {
          installed: true,
          stale: true,
          reason: describe("path is occupied by an unmanaged file"),
        };
      }
      const launcherInfo = await stat(launcherPath);
      if (!hasExecutableMode(launcherInfo.mode)) {
        return { installed: true, stale: true, reason: describe("is not executable") };
      }
      if (launcher.trim() !== generateHookScript("post-commit", command).trim()) {
        return {
          installed: true,
          stale: true,
          reason: describe("differs from the current runtime"),
        };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        installed: true,
        stale: true,
        reason: describe(`cannot be read: ${message}`),
      };
    }
  }

  return { installed: true, stale: false };
}

export async function getHookCommand(): Promise<HookCommand> {
  return resolveHookCommand();
}

export function generateManagedSection(command: HookCommand): string {
  const isPath = command.diffowl.includes("/") || command.diffowl.includes("\\");
  const quotedDiffOwl = shellQuote(command.diffowl);
  const quotedNode = shellQuote(command.node);
  const quotedCli = shellQuote(command.cli);
  const pathPrefix = command.pathDirs.length ? command.pathDirs.join(":") : undefined;
  const diffowlPathFallback = isPath
    ? `elif [ -x ${quotedDiffOwl} ]; then
  ${quotedDiffOwl} hook-run
`
    : "";
  const nodeCliRun = `if [ -x ${quotedNode} ] && [ -f ${quotedCli} ]; then
  ${quotedNode} ${quotedCli} hook-run
`;
  const commandRun = `elif command -v diffowl >/dev/null 2>&1; then
  diffowl hook-run
`;
  const runBlock = `${nodeCliRun}${diffowlPathFallback}${commandRun}else
  echo "diffowl: review not started; diffowl command not found or not executable; log: $DIFFOWL_LOG_FILE"
  echo "diffowl: review not started at $(date); diffowl command not found or not executable" >>"$DIFFOWL_LOG_FILE"
fi`;

  return `${HOOK_MARKER}
# Run diffowl review in the background (non-blocking)
# The subshell keeps this PATH, and any failure here, from the rest of the hook.
(
${generateHookLogSetup()}
${
  pathPrefix
    ? `PATH=${shellQuote(pathPrefix)}":$PATH"
export PATH
`
    : ""
}
${runBlock}
) || :
${HOOK_END_MARKER}
`;
}

/**
 * Everything runs in a background subshell: the push does not wait for it, the user's own checks
 * keep their environment, and they still get the pushed refs that Git writes to standard input.
 */
function generatePushSection(command: HookCommand): string {
  const quotedNode = shellQuote(command.node);
  const quotedCli = shellQuote(command.cli);
  return `${HOOK_MARKER}
# Update DiffOwl's pull request comment after this push (non-blocking)
(
  PATH=${shellQuote(command.pathDirs.join(":"))}":$PATH"
  export PATH
  if [ -x ${quotedNode} ] && [ -f ${quotedCli} ]; then
    ${quotedNode} ${quotedCli} comment-update-run
  elif command -v diffowl; then
    diffowl comment-update-run
  fi
) </dev/null >/dev/null 2>&1 &
${HOOK_END_MARKER}
`;
}

function generateSection(name: HookName, command: HookCommand): string {
  return name === "post-commit" ? generateManagedSection(command) : generatePushSection(command);
}

function launcherName(name: HookName): string {
  return `diffowl-${name}`;
}

async function getHookTarget(name: HookName): Promise<HookTarget> {
  const hooksDir = await getHooksDir();
  if (basename(hooksDir) !== "_" || basename(dirname(hooksDir)) !== ".husky") {
    return { kind: "git", hookPath: join(hooksDir, name) };
  }
  const { stdout } = await execa("git", ["rev-parse", "--absolute-git-dir", "--git-common-dir"]);
  const [gitDir, commonDir] = stdout.trim().split(/\r?\n/);
  if (!gitDir || !commonDir) {
    throw new Error("Git returned an empty Git directory.");
  }
  // Git prints the common directory relative to the current directory outside linked worktrees.
  const sharedLauncherPath = resolve(commonDir, "hooks", launcherName(name));
  return {
    kind: "husky",
    hookPath: join(dirname(hooksDir), name),
    // The choice behind the pre-push hook covers every worktree, so its launcher does too.
    launcherPath:
      name === "pre-push" ? sharedLauncherPath : join(gitDir, "hooks", launcherName(name)),
    sharedLauncherPath,
  };
}

async function isInRepository(path: string): Promise<boolean> {
  const { stdout } = await execa(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"],
    { reject: false },
  );
  return stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .some((directory) => {
      const inside = relative(directory, path);
      return !isAbsolute(inside) && inside.split(/[\\/]/)[0] !== "..";
    });
}

async function getHooksDir(): Promise<string> {
  const { stdout } = await execa("git", [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "hooks",
  ]);
  const hooksDir = stdout.trim();
  if (!hooksDir) {
    throw new Error("Git returned an empty hooks directory.");
  }
  return hooksDir;
}

/** `tool` is the program the hook's work runs, which a hook's PATH can lack. */
async function resolveHookCommand(tool: "gh" | "opencode" = "opencode"): Promise<HookCommand> {
  const diffowl = await resolveCommand("diffowl");
  const toolPath = await resolveCommand(tool);
  // Pin the exact Node runtime that launched this CLI. Hook environments can
  // resolve a different `node` from PATH than the user's interactive shell.
  const node = await resolveUpgradeSafePath(process.execPath);
  return {
    diffowl,
    node,
    cli: await resolveUpgradeSafePath(fileURLToPath(import.meta.url)),
    pathDirs: uniqueDirs([node, diffowl, toolPath]),
  };
}

/**
 * Homebrew installs into `<prefix>/Cellar/<formula>/<version>` and deletes that directory on
 * upgrade. `<prefix>/opt/<formula>` always links to the current version, so a hook that stores
 * the link keeps working. Other paths are returned as they are: a link found on PATH is not
 * necessarily lasting, since fnm creates one per shell.
 */
async function resolveUpgradeSafePath(path: string): Promise<string> {
  const match = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/(.+)$/.exec(path);
  if (!match) return path;
  const [, prefix = "", formula = "", file = ""] = match;
  const linked = join(prefix, "opt", formula, file);
  try {
    // The link can point to another installed version, which would change the pinned runtime.
    return (await realpath(linked)) === (await realpath(path)) ? linked : path;
  } catch {
    return path;
  }
}

async function resolveCommand(command: string): Promise<string> {
  const isWin = process.platform === "win32";
  try {
    if (isWin) {
      const { stdout } = await execa("where", [command]);
      const lines = stdout
        .trim()
        .split("\r\n")
        .map((line) => line.trim())
        .filter(Boolean);
      return lines[0] || command;
    }
    const { stdout } = await execa("which", [command]);
    return stdout.trim() || command;
  } catch {
    return command;
  }
}

function uniqueDirs(paths: string[]): string[] {
  const dirs = new Set<string>();
  for (const path of paths) {
    if (path.includes("/") || path.includes("\\")) {
      dirs.add(dirname(path));
    }
  }
  return [...dirs];
}

function generateHuskyManagedSection(name: HookName): string {
  if (name === "pre-push") {
    // Teammates share this file, so it says nothing when they did not turn updates on.
    return `${HOOK_MARKER}
# Resolve the machine-local launcher without storing machine-specific paths here.
(
  DIFFOWL_LAUNCHER="$(git rev-parse --git-common-dir)/hooks/${launcherName(name)}"
  if [ -x "$DIFFOWL_LAUNCHER" ]; then
    "$DIFFOWL_LAUNCHER"
  fi
) </dev/null >/dev/null 2>&1 &
${HOOK_END_MARKER}
`;
  }
  return `${HOOK_MARKER}
# Resolve the machine-local launcher without storing machine-specific paths here.
${generateHookLogSetup()}
DIFFOWL_GIT_DIR=$(git rev-parse --absolute-git-dir 2>/dev/null)
DIFFOWL_LAUNCHER="$DIFFOWL_GIT_DIR/hooks/${launcherName(name)}"
# A linked worktree without its own launcher uses the one in the shared Git directory.
if [ ! -e "$DIFFOWL_LAUNCHER" ]; then
  DIFFOWL_GIT_DIR=$(git rev-parse --git-common-dir 2>/dev/null)
  DIFFOWL_LAUNCHER="$DIFFOWL_GIT_DIR/hooks/${launcherName(name)}"
fi
if [ -n "$DIFFOWL_GIT_DIR" ] && [ -x "$DIFFOWL_LAUNCHER" ]; then
  "$DIFFOWL_LAUNCHER"
else
  echo "diffowl: review not started; local hook launcher not found; run 'diffowl hook install'; log: $DIFFOWL_LOG_FILE"
  echo "diffowl: review not started at $(date); local hook launcher not found; run 'diffowl hook install'" >>"$DIFFOWL_LOG_FILE"
fi
${HOOK_END_MARKER}
`;
}

function generateHookLogSetup(): string {
  return `DIFFOWL_SEARCH_DIR="$PWD"
while [ "$DIFFOWL_SEARCH_DIR" != "/" ] && [ ! -f "$DIFFOWL_SEARCH_DIR/.diffowl.yml" ] && [ ! -e "$DIFFOWL_SEARCH_DIR/.git" ]; do
  DIFFOWL_SEARCH_DIR=$(dirname "$DIFFOWL_SEARCH_DIR")
done
if [ -f "$DIFFOWL_SEARCH_DIR/.diffowl.yml" ]; then
  DIFFOWL_LOG_DIR="$DIFFOWL_SEARCH_DIR/.diffowl"
else
  DIFFOWL_LOG_DIR=".diffowl"
fi
DIFFOWL_LOG_FILE="$DIFFOWL_LOG_DIR/hook.log"
mkdir -p "$DIFFOWL_LOG_DIR"
# Keep local state out of Git, but add no rule where a link leads.
# noclobber leaves an existing file alone.
[ -L "$DIFFOWL_LOG_DIR" ] || (set -C; echo '*' >"$DIFFOWL_LOG_DIR/.gitignore") 2>/dev/null || :`;
}

function generateHookScript(name: HookName, command: HookCommand): string {
  return `${HOOK_SHEBANG}
${generateSection(name, command)}`;
}

/** Git runs a hook that has no shebang with `sh`, unless it is a compiled program. */
function isShellHook(content: string): boolean {
  const shebang = /^#!(.*)/.exec(content)?.[1];
  if (shebang === undefined) return !content.includes("\0");
  const [interpreter = "", ...args] = shebang.trim().split(/\s+/);
  const program =
    posix.basename(interpreter) === "env"
      ? (args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? "")
      : interpreter;
  return /^(?:ba|da|a|k|mk|z)?sh(?:\.exe)?$/.test(posix.basename(program));
}

function insertManagedSection(base: string, section: string): string {
  const lines = base.split("\n");
  const exit = finalExitIndex(lines);
  if (exit === -1) return `${base}\n\n${section}`;
  const beforeExit = lines.slice(0, exit).join("\n").trimEnd();
  return `${beforeExit}\n\n${section}${lines.slice(exit).join("\n")}\n`;
}

/**
 * Index of an `exit` or `exec` that always ends the script, or -1. Nothing after it runs. An `exec`
 * that only redirects output does not end the script.
 */
function finalExitIndex(lines: string[]): number {
  const last = lines.map((line) => !/^\s*(?:#|$)/.test(line)).lastIndexOf(true);
  if (!/^\s*(?:exit\b|exec\s+(?!\d*[<>]|&>))/.test(lines[last] ?? "")) return -1;
  // Remove escaped characters, closed strings, and comments from the code before it.
  const before = lines
    .slice(0, last)
    .join("\n")
    .replace(/\\.|'[^']*'|"(?:\\[^]|[^"\\])*"|(?<=^|[\s;&|()])#.*/gm, "");
  // After an open quote, `test … &&`, a pipe, or a line continuation, it is part of that command.
  return /['"]|(?:&&|\|&?|\\)\s*$/.test(before) ? -1 : last;
}

function removeManagedSection(content: string): string {
  let lines = content.split("\n");
  lines = removeSectionByMarkers(lines, HOOK_MARKER, HOOK_END_MARKER);
  return lines.join("\n").trim();
}

function removeSectionByMarkers(lines: string[], startMarker: string, endMarker: string): string[] {
  const start = lines.findIndex((line) => line.includes(startMarker));
  if (start === -1) return lines;
  const end = lines.findIndex((line, index) => index > start && line.includes(endMarker));
  const endIndex = end === -1 ? start : end;
  return [...lines.slice(0, start), ...lines.slice(endIndex + 1)];
}

function extractManagedSection(content: string): string | undefined {
  const lines = content.split("\n");
  const start = lines.findIndex((line) => line.includes(HOOK_MARKER));
  if (start === -1) return undefined;
  const end = lines.findIndex((line, index) => index > start && line.includes(HOOK_END_MARKER));
  if (end === -1) return undefined;
  return lines.slice(start, end + 1).join("\n");
}

function isOnlyShebangs(content: string): boolean {
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 && lines.every((line) => line === HOOK_SHEBANG);
}

function isManagedLauncher(content: string): boolean {
  const lines = content.trim().split("\n");
  return (
    lines[0] === HOOK_SHEBANG &&
    lines[1] === HOOK_MARKER &&
    lines.at(-1) === HOOK_END_MARKER &&
    lines.filter((line) => line === HOOK_MARKER).length === 1 &&
    lines.filter((line) => line === HOOK_END_MARKER).length === 1
  );
}

/** The check Git makes before it runs a hook. Windows has no such permission, so it always passes. */
async function canExecute(path: string): Promise<boolean> {
  return access(path, constants.X_OK).then(
    () => true,
    () => false,
  );
}

function hasExecutableMode(mode: number): boolean {
  return process.platform === "win32" || (mode & 0o111) !== 0;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
