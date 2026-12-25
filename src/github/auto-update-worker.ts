import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { ensureDiffOwlDir, getProjectRoot, loadConfig } from "../config.js";
import { childEnvironment } from "../git/environment.js";
import {
  acquireHookReviewLock,
  execaHookWorkerProcess,
  loggedStdio,
  releaseHookReviewLock,
} from "../git/hooks.js";
import { trimHookLog } from "../review/retention.js";
import { loadPublishPreferences } from "../review-preference.js";
import { autoUpdateComment } from "./auto-update.js";

const TRIGGERS = ["review", "findings", "push"] as const;
/** What changed the state that a published comment describes. */
export type CommentUpdateTrigger = (typeof TRIGGERS)[number];

// A pre-push hook runs before the push, and the user's own checks can run in between.
const PUSH_TIMEOUT_MS = 10 * 60_000;
const PUSH_POLL_MS = 1_000;
// A new pull request usually follows its push, and opening one sends no local signal.
const PULL_REQUEST_TIMEOUT_MS = 5 * 60_000;
const PULL_REQUEST_POLL_MS = 15_000;

/**
 * Starts a background update when the user turned automatic updates on. It never throws and
 * prints nothing, because its callers are hooks and commands that finished their own work.
 */
export async function requestCommentUpdate(trigger: CommentUpdateTrigger): Promise<void> {
  let logFile: string | undefined;
  try {
    if (!(await loadPublishPreferences()).auto) return;
    await followProject(trigger);
    logFile = join(await ensureDiffOwlDir(), "hook.log");
    await trimHookLog(logFile, (await loadConfig()).retention.hook_log_kb * 1024);
    const queue = await getQueueDir();
    await mkdir(queue, { recursive: true });
    // One file per trigger: repeating a trigger that is still waiting asks for nothing new.
    await writeFile(join(queue, trigger), "");
    const log = openSync(logFile, "a");
    try {
      const worker = execaHookWorkerProcess.start({
        command: process.execPath,
        args: [fileURLToPath(import.meta.url), "comment-update-worker"],
        options: {
          detached: true,
          cleanup: false,
          cwd: process.cwd(),
          stdio: loggedStdio(log),
          ...childEnvironment("repository"),
        },
      });
      await worker.spawned;
      worker.unref();
    } finally {
      closeSync(log);
    }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (logFile)
      await appendFile(logFile, `${logLine(describeFailure(failure))}\n`).catch(() => {});
  }
}

/**
 * Git runs hooks at the top of the worktree, but a project in a subfolder keeps its own reviews.
 * A push therefore updates from the project whose review or finding last asked for an update.
 */
async function followProject(trigger: CommentUpdateTrigger): Promise<void> {
  const file = join(await getGitStateDir(), "comment-project");
  if (trigger !== "push") {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, getProjectRoot());
  } else if (existsSync(file)) {
    const projectRoot = await readFile(file, "utf8");
    if (existsSync(projectRoot)) process.chdir(projectRoot);
  }
}

/** Handles every waiting request, one worker per project in a checkout at a time. */
export async function runCommentUpdateWorker(): Promise<void> {
  const queue = await getQueueDir();
  const lockFile = join(queue, "lock");
  // The outer check catches a request whose own worker found the lock taken just before release.
  while ((await waitingTriggers(queue)).length > 0) {
    if (!acquireHookReviewLock(lockFile)) return;
    try {
      let triggers = await takeTriggers(queue);
      while (triggers.length > 0) {
        console.log(logLine(await update(triggers).catch(describeFailure)));
        triggers = await takeTriggers(queue);
      }
    } finally {
      releaseHookReviewLock(lockFile);
    }
  }
}

async function update(triggers: CommentUpdateTrigger[]): Promise<string> {
  const projectRoot = getProjectRoot();
  const pushed = triggers.includes("push") && (await waitForPush(projectRoot));
  const giveUpAt = Date.now() + (pushed ? PULL_REQUEST_TIMEOUT_MS : 0);
  while (true) {
    const { auto, includeFindings } = await loadPublishPreferences();
    if (!auto) return "automatic updates were turned off";
    const result = await autoUpdateComment({ projectRoot, includeFindings });
    if (result.kind === "no-pull-request" && Date.now() < giveUpAt) {
      await sleep(PULL_REQUEST_POLL_MS);
      continue;
    }
    return "url" in result ? `${result.kind} ${result.url}` : `skipped, ${result.reason}`;
  }
}

/**
 * Waits until a remote-tracking branch is at HEAD, which Git records once a push succeeds. The
 * hook cannot wait for its parent process instead: under Husky that is not `git push`.
 */
async function waitForPush(cwd: string): Promise<boolean> {
  const giveUpAt = Date.now() + PUSH_TIMEOUT_MS;
  while (true) {
    const args = ["for-each-ref", "--points-at", "HEAD", "--count=1", "refs/remotes"];
    if ((await execa("git", args, { cwd })).stdout !== "") return true;
    if (Date.now() >= giveUpAt) return false;
    await sleep(PUSH_POLL_MS);
  }
}

/** This worktree's own Git directory, where a branch cannot place a file or a link. */
async function getGitStateDir(): Promise<string> {
  const { stdout } = await execa("git", ["rev-parse", "--absolute-git-dir"]);
  return join(stdout, "diffowl");
}

async function getQueueDir(): Promise<string> {
  const project = createHash("sha256").update(getProjectRoot()).digest("hex").slice(0, 16);
  return join(await getGitStateDir(), "comment-updates", project);
}

async function waitingTriggers(queue: string): Promise<CommentUpdateTrigger[]> {
  const files = new Set(await readdir(queue));
  return TRIGGERS.filter((trigger) => files.has(trigger));
}

/** Removes the requests before the update reads any state, so a later change asks again. */
async function takeTriggers(queue: string): Promise<CommentUpdateTrigger[]> {
  const triggers = await waitingTriggers(queue);
  await Promise.all(triggers.map((trigger) => unlink(join(queue, trigger))));
  return triggers;
}

function logLine(message: string): string {
  return `diffowl: pull request comment: ${message}`;
}

function describeFailure(error: Error): string {
  return `not updated: ${error.message}`;
}
