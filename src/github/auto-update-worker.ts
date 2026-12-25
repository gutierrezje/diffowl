import { closeSync, existsSync, openSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { ensureDiffOwlDir, getProjectRoot } from "../config.js";
import { childEnvironment } from "../git/environment.js";
import {
  acquireHookReviewLock,
  execaHookWorkerProcess,
  loggedStdio,
  releaseHookReviewLock,
} from "../git/hooks.js";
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
    const dir = await ensureDiffOwlDir();
    logFile = join(dir, "hook.log");
    await mkdir(requestsDir(dir), { recursive: true });
    // One file per trigger: repeating a trigger that is still waiting asks for nothing new.
    await writeFile(join(requestsDir(dir), trigger), "");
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
  const { stdout: gitDir } = await execa("git", ["rev-parse", "--absolute-git-dir"]);
  const file = join(gitDir, "diffowl", "comment-project");
  if (trigger !== "push") {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, getProjectRoot());
  } else if (existsSync(file)) {
    const projectRoot = await readFile(file, "utf8");
    if (existsSync(projectRoot)) process.chdir(projectRoot);
  }
}

/** Handles every waiting request, one worker per checkout at a time. */
export async function runCommentUpdateWorker(): Promise<void> {
  const dir = await ensureDiffOwlDir();
  const lockFile = join(dir, "comment-update.lock");
  // The outer check catches a request whose own worker found the lock taken just before release.
  while ((await waitingTriggers(dir)).length > 0) {
    if (!acquireHookReviewLock(lockFile)) return;
    try {
      let triggers = await takeTriggers(dir);
      while (triggers.length > 0) {
        console.log(logLine(await update(dir, triggers).catch(describeFailure)));
        triggers = await takeTriggers(dir);
      }
    } finally {
      releaseHookReviewLock(lockFile);
    }
  }
}

async function update(dir: string, triggers: CommentUpdateTrigger[]): Promise<string> {
  const projectRoot = getProjectRoot();
  // Outlives this request, so a later review cannot publish a fix that is still uncommitted.
  const unpublishedFindings = join(requestsDir(dir), "unpublished-findings");
  if (triggers.includes("findings")) await writeFile(unpublishedFindings, "");
  const pushed = triggers.includes("push") && (await waitForPush(projectRoot));
  const giveUpAt = Date.now() + (pushed ? PULL_REQUEST_TIMEOUT_MS : 0);
  while (true) {
    const { auto, includeFindings } = await loadPublishPreferences();
    if (!auto) return "automatic updates were turned off";
    const result = await autoUpdateComment({
      projectRoot,
      includeFindings,
      findingsMayBeUnpushed: !triggers.includes("push") && existsSync(unpublishedFindings),
    });
    if (result.kind === "no-pull-request" && Date.now() < giveUpAt) {
      await sleep(PULL_REQUEST_POLL_MS);
      continue;
    }
    if ("url" in result) await rm(unpublishedFindings, { force: true });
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

function requestsDir(dir: string): string {
  return join(dir, "comment-updates");
}

async function waitingTriggers(dir: string): Promise<CommentUpdateTrigger[]> {
  const files = new Set(await readdir(requestsDir(dir)));
  return TRIGGERS.filter((trigger) => files.has(trigger));
}

/** Removes the requests before the update reads any state, so a later change asks again. */
async function takeTriggers(dir: string): Promise<CommentUpdateTrigger[]> {
  const triggers = await waitingTriggers(dir);
  await Promise.all(triggers.map((trigger) => unlink(join(requestsDir(dir), trigger))));
  return triggers;
}

function logLine(message: string): string {
  return `diffowl: pull request comment: ${message}`;
}

function describeFailure(error: Error): string {
  return `not updated: ${error.message}`;
}
