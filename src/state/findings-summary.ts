import { existsSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { getStagedDiff } from "../git/diff.js";
import { filterReachableCommits } from "../git/reachability.js";
import { closeStateDatabase, getStateDbPath, openStateDatabaseForRead } from "./db.js";
import { trimHookLog } from "../review/retention.js";
import { computeDiffHash } from "./persist.js";
import type { SqliteDatabase } from "./sqlite.js";
import type { FindingStatus, ReviewSeverity } from "./types.js";

const INSPECT_COMMAND = "diffowl findings list";

/**
 * The only in-process bound that exists on this read.
 *
 * D-17 gives the whole summary a budget of roughly one second, and plan 01-03 installs the Claude
 * SessionStart entry with a 5-second external timeout as the outer backstop. 800ms sits comfortably
 * under the inner budget while leaving room for the git legs, and well under the outer one — so if
 * a concurrent hook worker holds the database, this read gives up long before either bound is hit.
 * Every other caller keeps `BUSY_TIMEOUT_MS`'s 5000ms, which is fine for a command a user ran.
 *
 * Deliberately NOT paired with a promise race, a timer, or an abort signal: node:sqlite's
 * DatabaseSync is fully synchronous, so `prepare(...).all()` blocks the main thread while SQLite
 * busy-waits internally and the event loop cannot service a timer callback while that call is in
 * flight. Such a guard would look correct in review and do nothing at runtime. The busy_timeout
 * pragma is the only in-process control that exists here.
 */
const SUMMARY_BUSY_TIMEOUT_MS = 800;

/**
 * The bound on the other leg of the same budget. The staged gate below fires whenever any
 * unresolved staged observation exists — common in an active repo — so a `git diff --staged` sits
 * on the session-start path by default, and a textconv or LFS diff driver can make it take as long
 * as it likes. `maxBuffer` in src/git/diff.ts bounds the output size, never the runtime.
 *
 * Matched to SUMMARY_BUSY_TIMEOUT_MS rather than derived independently: both legs are guarding the
 * same ~1s D-17 design target, and one number is easier to keep honest than two. The pathological
 * case where both legs time out is ~1.6s, over the soft target but comfortably inside the 5-second
 * external kill on the hook entry that plan 01-03 installs, which is the hard bound.
 *
 * Unlike the busy timeout above, this one is enforced by killing a real child process, so it works
 * — git is spawned asynchronously and the event loop is free while it runs.
 */
const STAGED_DIFF_TIMEOUT_MS = 800;

/**
 * The cap `logSummaryDegradation` trims `hook.log` to before appending.
 *
 * Mirrors `retention.hook_log_kb`'s default instead of reading the configured value, because this
 * module is reached from `findings summary`, the one command that deliberately runs without config
 * (D-17 — see the action in src/cli.ts). Loading config here to trim a log would add exactly the
 * failure path and the I/O that the no-config rule exists to keep off the session-start path, so a
 * repo that raised or lowered `hook_log_kb` gets the default bound for degradation lines only. The
 * post-commit hook path still honours the configured value (src/git/hooks.ts).
 */
const SUMMARY_LOG_MAX_BYTES = 1024 * 1024;

// Duplicated locally rather than imported from src/eval/score.ts: .planning/codebase/
// ARCHITECTURE.md places eval/ as a sibling layer to state/, so importing it here would create a
// backwards layer dependency for a three-line constant.
const SEVERITY_RANK = {
  error: 3,
  warning: 2,
  info: 1,
} satisfies Record<ReviewSeverity, number>;

export interface FindingSummary {
  openCount: number;
  regressedCount: number;
  topSeverity: ReviewSeverity | null;
  inspectCommand: string;
}

export interface FindingSummaryOptions {
  cwd?: string;
  dependencies?: FindingSummaryDependencies;
  /**
   * Counts every unresolved finding regardless of whether its reviews' target commits are reachable
   * from HEAD (D-09, `findings summary --all`). Skips the reachability step entirely rather than
   * computing it and discarding the answer, so a failure confined to *that* leg — a garbage-collected
   * or rebased-away SHA, an unreadable object store — cannot hide findings the flag was asked to
   * show. Running the ancestry calls anyway would preserve the exact failure this routes around.
   *
   * The guarantee stops there, and deliberately does not extend to git generally: the CLI resolves
   * the shared state directory before this option is ever read, and that shells out to git too, so a
   * git binary failing in a way `getSharedDiffOwlDir` does not recognise still degrades to the empty
   * summary under `--all`. Narrowed here rather than widened in code, because degrading state-root
   * resolution per-flag would give `--all` a second, divergent fail-silent path.
   *
   * Staged rows are unaffected: D-03's diff-hash gate governs those, and a stale staged finding
   * stays out of the summary here and remains visible through `findings list`.
   */
  includeUnreachable?: boolean;
}

export interface FindingSummaryDependencies {
  getStagedDiff: typeof getStagedDiff;
  filterReachableCommits: typeof filterReachableCommits;
}

interface SummaryRow {
  findingId: string;
  status: FindingStatus;
  severity: ReviewSeverity;
  observationId: number;
  targetCommit: string | null;
  diffHash: string;
}

type CommittedSummaryRow = SummaryRow & { targetCommit: string };

/**
 * The value every degradation in this module falls back to. Exported so the CLI's own outer
 * fail-silent boundary can publish the same nothing-to-report document the inner legs produce,
 * instead of restating INSPECT_COMMAND — the inspect command is part of a published JSON contract
 * (D-08), so it must have exactly one definition.
 */
export const EMPTY_FINDING_SUMMARY: FindingSummary = {
  openCount: 0,
  regressedCount: 0,
  topSeverity: null,
  inspectCommand: INSPECT_COMMAND,
};

/**
 * Aggregate, read-only projection over unresolved findings reachable from HEAD (D-18 service
 * boundary). Returns only counts and a top severity — never finding text — so downstream
 * projections (CLI text, published JSON, MCP) cannot leak finding content by construction.
 */
export async function getFindingSummary(
  diffOwlDir: string,
  options: FindingSummaryOptions = {},
): Promise<FindingSummary> {
  // Guard first, before anything else: openStateDatabase unconditionally creates diffOwlDir and
  // applies the full migration schema (src/state/db.ts). A read-only summary must not
  // materialize .diffowl/state.db in a repo where DiffOwl has never run, so this check must
  // happen before openStateDatabase (via withFindingDatabase) is ever called.
  if (!existsSync(getStateDbPath(diffOwlDir))) {
    return EMPTY_FINDING_SUMMARY;
  }

  // Outer fail-silent boundary (D-17). Every named degradation below already logs and degrades on
  // its own; this catch exists for the unnamed ones, because the caller at session start is a hook
  // whose non-zero exit puts an error in front of the user at exactly the moment D-17 protects.
  // Nothing thrown from here may reach that caller.
  try {
    return await computeFindingSummary(diffOwlDir, options);
  } catch (error) {
    await logSummaryDegradation(diffOwlDir, "unexpected failure", error);
    return EMPTY_FINDING_SUMMARY;
  }
}

async function computeFindingSummary(
  diffOwlDir: string,
  options: FindingSummaryOptions,
): Promise<FindingSummary> {
  const dependencies = options.dependencies ?? {
    getStagedDiff,
    filterReachableCommits,
  };
  const rows = await readUnresolvedObservationRows(diffOwlDir);
  if (rows === null || rows.length === 0) {
    return EMPTY_FINDING_SUMMARY;
  }

  // A null targetCommit means the review targeted the staging area (src/review/context.ts), so the
  // two kinds of row are admitted by different gates: reachability for commits, diff-hash equality
  // for staged rows.
  const committedRows: CommittedSummaryRow[] = [];
  const stagedRows: SummaryRow[] = [];
  for (const row of rows) {
    if (isCommittedSummaryRow(row)) committedRows.push(row);
    else stagedRows.push(row);
  }

  const admittedRows: SummaryRow[] = [];
  if (options.includeUnreachable) {
    // No reachability call on this path at all — see FindingSummaryOptions.includeUnreachable for
    // why skipping is the requirement rather than filtering with an always-true predicate.
    admittedRows.push(...committedRows);
  } else {
    const reachableCommits = await resolveReachableCommits(
      diffOwlDir,
      committedRows,
      options.cwd,
      dependencies.filterReachableCommits,
    );
    if (reachableCommits === null) {
      // Empty, never partial: a summary built from staged rows alone would report a lower count than
      // reality and read as reassuring, which is worse than reporting nothing (D-17).
      return EMPTY_FINDING_SUMMARY;
    }
    admittedRows.push(...committedRows.filter((row) => reachableCommits.has(row.targetCommit)));
  }

  if (stagedRows.length > 0) {
    admittedRows.push(
      ...(await admitStagedRows(diffOwlDir, stagedRows, options.cwd, dependencies.getStagedDiff)),
    );
  }

  return summarizeRows(admittedRows);
}

async function readUnresolvedObservationRows(diffOwlDir: string): Promise<SummaryRow[] | null> {
  try {
    // Deliberately not withFindingDatabase: that helper is shared by six write-capable commands and
    // routes through openStateDatabase, which creates the directory and migrates the schema. This
    // path needs the read-only open and the two options below, and widening the shared helper to
    // carry them would change behavior for callers that have no reason to want it.
    const state = await openStateDatabaseForRead(diffOwlDir, {
      busyTimeoutMs: SUMMARY_BUSY_TIMEOUT_MS,
    });
    try {
      return queryUnresolvedObservationRows(state.db);
    } finally {
      // Nothing was written, so there is nothing to checkpoint — and the truncating checkpoint
      // takes an exclusive lock, which would make this read's close the very stall D-17 forbids.
      closeStateDatabase(state, { checkpoint: false });
    }
  } catch (error) {
    // Corrupt file, unreadable file, or a schema this build cannot serve. All of them mean the
    // summary has nothing trustworthy to report, and none of them may break session start.
    await logSummaryDegradation(diffOwlDir, "state database could not be read", error);
    return null;
  }
}

async function resolveReachableCommits(
  diffOwlDir: string,
  committedRows: readonly CommittedSummaryRow[],
  cwd: string | undefined,
  filterCommits: typeof filterReachableCommits,
): Promise<Set<string> | null> {
  try {
    return await filterCommits(
      committedRows.map((row) => row.targetCommit),
      cwd,
    );
  } catch (error) {
    // filterReachableCommits already folds git's own failure modes (exit 1 and exit 128) into
    // "not reachable", so reaching this catch means git broke its documented exit-code contract or
    // could not be spawned at all. Surfacing it as a rejection is what D-17 forbids.
    await logSummaryDegradation(diffOwlDir, "reachability check failed", error);
    return null;
  }
}

/**
 * D-03's staged-review admission gate: a staged finding is auto-injected only while the staging
 * area still hashes to the diff that was reviewed.
 *
 * Two properties here look like bugs and are not:
 *
 * 1. The gate is deliberately strict. Staging one extra unrelated file changes the raw diff,
 *    changes the hash, and drops the staged findings from the summary. That is accepted — the gate
 *    governs auto-injection only, not visibility: excluded findings stay fully available through
 *    `diffowl findings list` (D-04).
 * 2. The gate is what separates worktrees. `state.db` is shared across every worktree of a repo
 *    (resolved via `git --git-common-dir`), and a null `target_commit` carries no worktree
 *    identity, so without this gate worktree A's staged findings surface inside worktree B. The
 *    staging area is per-worktree, so hash equality is the worktree discriminator — no new column
 *    and no per-worktree state.
 *
 * The diff is computed once per call, never per row: one `git diff --staged` per observation would
 * be the whole D-17 budget.
 */
async function admitStagedRows(
  diffOwlDir: string,
  stagedRows: readonly SummaryRow[],
  cwd: string | undefined,
  readStagedDiff: typeof getStagedDiff,
): Promise<SummaryRow[]> {
  const stagedHashes = await computeStagedDiffHashes(diffOwlDir, cwd, readStagedDiff);
  if (stagedHashes === null) {
    return [];
  }
  return stagedRows.filter((row) => stagedHashes.has(row.diffHash));
}

async function computeStagedDiffHashes(
  diffOwlDir: string,
  cwd: string | undefined,
  readStagedDiff: typeof getStagedDiff,
): Promise<Set<string> | null> {
  try {
    const staged = await readStagedDiff(cwd, { timeoutMs: STAGED_DIFF_TIMEOUT_MS });
    if (staged.diagnostics?.length) {
      await logSummaryDegradation(
        diffOwlDir,
        "staged diff truncated",
        staged.diagnostics.join(" "),
      );
      return null;
    }
    const hashes = new Set([computeDiffHash(staged.raw)]);
    // Older reviews hashed Execa's default output, which removes one final LF or CRLF.
    // Keep the exact hash for new reviews and also recognize that historical representation.
    if (staged.raw.endsWith("\n")) {
      const newlineLength = staged.raw.endsWith("\r\n") ? 2 : 1;
      hashes.add(computeDiffHash(staged.raw.slice(0, -newlineLength)));
    }
    return hashes;
  } catch (error) {
    // Fail closed, not loud: D-03 states that if the staged diff cannot be produced inside the
    // budget, D-17 wins and nothing is injected. Excluding is the safe direction.
    //
    // Logged rather than swallowed for a reason specific to this gate. D-04's mitigation for an
    // excluded finding is "still visible via `diffowl findings list`", and that mitigation does not
    // reach the consumer this path exists for: an agent at session start sees the summary and
    // nothing else, so a silent exclusion here is indistinguishable from a clean repository. The
    // log is the diagnostic channel, and it is structurally incapable of breaking session start
    // because logSummaryDegradation never rejects (see its own catch).
    await logSummaryDegradation(diffOwlDir, "staged diff unavailable", error);
    return null;
  }
}

/**
 * The one place a degradation inside the summary path becomes visible. Appends to the same
 * `.diffowl/hook.log` the post-commit hook path already writes to, so there is a single place to
 * look. `.planning/codebase/CONCERNS.md` flags ~20 silent catch blocks as a known defect, and D-17
 * calls out logging specifically so this does not become the twenty-first.
 *
 * Three properties are load-bearing:
 *
 * 1. It never rejects. A diagnostic channel that can throw would reintroduce exactly the
 *    session-start failure the fail-silent boundary exists to prevent.
 * 2. It is bounded. Session start runs on every session, so an unbounded append here would grow
 *    `hook.log` without limit for as long as a degradation keeps recurring — the post-commit path
 *    caps the same file, and this one has more occasions to write to it. See
 *    SUMMARY_LOG_MAX_BYTES for why the cap is a constant rather than the configured value.
 * 3. It never creates a directory. The callers inside this module run after the
 *    `existsSync(getStateDbPath(...))` short-circuit, so `diffOwlDir` provably exists by then;
 *    appending (rather than ensuring the directory first) keeps it impossible for logging to
 *    violate the no-state-from-a-read property. The CLI caller has no such guarantee, and relies
 *    on the same rule from the other side: a missing directory loses the line, it does not create
 *    one in a repository the user never ran DiffOwl in.
 */
export async function logSummaryDegradation(
  diffOwlDir: string,
  reason: string,
  cause: unknown,
): Promise<void> {
  const message = describeSummaryError(cause);
  try {
    // Trim before appending, the same order src/git/hooks.ts uses. trimHookLog swallows its own
    // errors and no-ops on a missing file, so it cannot break property 1 below or create the
    // directory property 2 forbids.
    await trimHookLog(join(diffOwlDir, "hook.log"), SUMMARY_LOG_MAX_BYTES);
    await appendFile(
      join(diffOwlDir, "hook.log"),
      `diffowl: findings summary degraded at ${new Date().toISOString()} — ${reason}: ${message}\n`,
      "utf-8",
    );
  } catch {
    // The one swallow D-17 permits: if the log itself cannot be written there is nowhere left to
    // report to, and failing here would defeat the boundary this function serves.
  }
}

/**
 * Coercing an arbitrary caught value is itself fallible — a throwing `toString`, or an `Error`
 * whose `message` is a throwing getter — and `logSummaryDegradation` promises never to reject.
 * Falling back to a placeholder rather than rethrowing keeps the reason, which is the half of the
 * line that actually identifies the failure, in the log.
 */
function describeSummaryError(cause: unknown): string {
  try {
    return cause instanceof Error ? cause.message : String(cause);
  } catch {
    return "<error value could not be stringified>";
  }
}

export function hasReportableFindings(summary: FindingSummary): boolean {
  return summary.openCount > 0 || summary.regressedCount > 0;
}

function queryUnresolvedObservationRows(db: SqliteDatabase): SummaryRow[] {
  // Join through finding_observations.review_id, never through findings.last_review_id:
  // last_review_id is a single global pointer, so reviewing a finding on one branch overwrites
  // the pointer set on another and hides a genuinely open, genuinely reachable finding (D-01).
  return db
    .prepare(`
      SELECT
        o.finding_id AS findingId,
        f.status AS status,
        o.severity AS severity,
        o.id AS observationId,
        operation.head_commit AS targetCommit,
        operation.diff_hash AS diffHash
      FROM finding_observations o
      JOIN findings f ON f.id = o.finding_id
      JOIN reviews r ON r.id = o.review_id
      JOIN review_operations operation ON operation.id = r.operation_id
      WHERE f.status IN ('open', 'regressed')
    `)
    .all()
    .map((row) =>
      z
        .object({
          findingId: z.string(),
          status: z.enum(["open", "deferred", "dismissed", "fixed", "regressed"]),
          severity: z.enum(["error", "warning", "info"]),
          observationId: z.number(),
          targetCommit: z.string().nullable(),
          diffHash: z.string(),
        })
        .parse(row),
    );
}

function isCommittedSummaryRow(row: SummaryRow): row is CommittedSummaryRow {
  return row.targetCommit !== null;
}

function summarizeRows(rows: SummaryRow[]): FindingSummary {
  const rowsByFindingId = new Map<string, SummaryRow[]>();
  for (const row of rows) {
    const existing = rowsByFindingId.get(row.findingId);
    if (existing) {
      existing.push(row);
    } else {
      rowsByFindingId.set(row.findingId, [row]);
    }
  }

  let openCount = 0;
  let regressedCount = 0;
  let topSeverity: ReviewSeverity | null = null;

  for (const findingRows of rowsByFindingId.values()) {
    // findings.status is constant across every observation of one finding, so any row carries it.
    const status = findingRows[0]!.status;
    if (status === "open") {
      openCount++;
    } else if (status === "regressed") {
      regressedCount++;
    }

    const latestObservation = findingRows.reduce((latest, row) =>
      row.observationId > latest.observationId ? row : latest,
    );
    if (
      topSeverity === null ||
      SEVERITY_RANK[latestObservation.severity] > SEVERITY_RANK[topSeverity]
    ) {
      topSeverity = latestObservation.severity;
    }
  }

  return { openCount, regressedCount, topSeverity, inspectCommand: INSPECT_COMMAND };
}
