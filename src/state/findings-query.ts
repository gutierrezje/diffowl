import type { SqliteDatabase } from "./sqlite.js";
import {
  LocatorAmbiguousError,
  LocatorNotFoundError,
  parseLatestOrdinalLocator,
  resolveFindingIdFromCandidates,
  resolveLatestOrdinalFindingId,
} from "../output/locator.js";
import { closeStateDatabase, openStateDatabaseForRead, runInTransaction } from "./db.js";
import { openStateDatabaseForWrite } from "./write-database.js";
import { deferFinding, dismissFinding, fixFinding, reopenFinding } from "./lifecycle.js";
import { listFindingEvents } from "./repositories/events.js";
import {
  getFindingById,
  listAllFindings,
  listFindingsByStatuses,
} from "./repositories/findings.js";
import {
  countObservationsByFindingIds,
  getObservationForReviewAndFinding,
  getLatestObservationForFinding,
  listReportedFindingIds,
} from "./repositories/observations.js";
import { getLatestReviewOfCommit } from "./repositories/reviews.js";
import { isActionableStatus } from "./reconcile.js";
import type {
  FindingEventRecord,
  FindingObservationRecord,
  FindingRecord,
  FixFindingInput,
  LifecycleMutationInput,
} from "./types.js";

export interface FindingDetail {
  finding: FindingRecord;
  observation: FindingObservationRecord | null;
  events: FindingEventRecord[];
  occurrence_count: number;
}

export interface FindingListItem {
  finding: FindingRecord;
  observation: FindingObservationRecord | null;
  occurrence_count: number;
}

export async function withFindingDatabase<T>(
  diffOwlDir: string,
  fn: (db: SqliteDatabase) => T,
): Promise<T> {
  const state = await openStateDatabaseForWrite(diffOwlDir);
  try {
    return fn(state.db);
  } finally {
    closeStateDatabase(state);
  }
}

export async function withFindingDatabaseForRead<T>(
  diffOwlDir: string,
  fn: (db: SqliteDatabase) => T,
): Promise<T> {
  const state = await openStateDatabaseForRead(diffOwlDir);
  try {
    return fn(state.db);
  } finally {
    closeStateDatabase(state, { checkpoint: false });
  }
}

export function listUnresolvedFindings(db: SqliteDatabase): FindingListItem[] {
  return listFindingsByStatuses(db, ["open", "regressed"]).map((finding) =>
    toFindingListItem(db, finding),
  );
}

export function getFindingDetail(
  db: SqliteDatabase,
  findingId: string,
  reviewId?: string,
): FindingDetail | undefined {
  const finding = getFindingById(db, findingId);
  if (!finding) {
    return undefined;
  }
  return toFindingDetail(db, finding, reviewId);
}

/** The checkout a `latest:N` locator is read from. */
export interface LocatorScope {
  /** Commit at HEAD where the command runs; null when unknown or not needed. */
  head: string | null;
}

interface FindingLocatorSelection {
  findingId: string;
  reviewId: string | null;
}

export function resolveFindingLocator(
  db: SqliteDatabase,
  locator: string,
  scope: LocatorScope,
): string {
  return resolveFindingSelection(db, locator, scope).findingId;
}

export function requireFindingDetail(
  db: SqliteDatabase,
  locator: string,
  scope: LocatorScope,
  reviewId?: string,
): FindingDetail {
  const selection = resolveFindingSelection(db, locator, scope);
  if (reviewId !== undefined && selection.reviewId !== null) {
    throw new LocatorNotFoundError(
      "The --review option cannot be used with latest:N because latest:N already selects a review.",
    );
  }

  const observationReviewId = reviewId ?? selection.reviewId ?? undefined;
  const detail = getFindingDetail(db, selection.findingId, observationReviewId);
  if (!detail) {
    throw new LocatorNotFoundError(`Finding ${selection.findingId} was not found.`);
  }
  if (observationReviewId !== undefined && detail.observation === null) {
    throw new LocatorNotFoundError(
      `Finding ${selection.findingId} was not observed in review ${observationReviewId}.`,
    );
  }
  return detail;
}

function resolveFindingSelection(
  db: SqliteDatabase,
  locator: string,
  scope: LocatorScope,
): FindingLocatorSelection {
  const latestOrdinal = parseLatestOrdinalLocator(locator);
  if (latestOrdinal !== null) {
    const review = scope.head === null ? undefined : getLatestReviewOfCommit(db, scope.head);
    if (!review) {
      throw new LocatorNotFoundError(
        "No review of this checkout's HEAD commit. latest:N reads the newest report for HEAD; use the fnd_ ID printed beside the finding.",
      );
    }
    return {
      findingId: resolveLatestOrdinalFindingId(
        latestOrdinal,
        listReportedFindingIds(db, review.id),
      ),
      reviewId: review.id,
    };
  }

  return {
    findingId: resolveFindingIdFromCandidates(locator, listAllFindings(db)),
    reviewId: null,
  };
}

export function mutateFinding(
  db: SqliteDatabase,
  locator: string,
  scope: LocatorScope,
  mutation: (findingId: string) => FindingRecord,
): FindingDetail {
  return runInTransaction(db, () => {
    const findingId = resolveFindingLocator(db, locator, scope);
    const updated = mutation(findingId);
    const detail = getFindingDetail(db, updated.id);
    if (!detail) {
      throw new LocatorNotFoundError(`Finding ${updated.id} was not found after mutation.`);
    }
    return detail;
  });
}

export function dismissFindingByLocator(
  db: SqliteDatabase,
  locator: string,
  input: LifecycleMutationInput & { reason: string },
  scope: LocatorScope,
): FindingDetail {
  return mutateFinding(db, locator, scope, (findingId) => dismissFinding(db, findingId, input));
}

export function deferFindingByLocator(
  db: SqliteDatabase,
  locator: string,
  input: LifecycleMutationInput & { reason: string },
  scope: LocatorScope,
): FindingDetail {
  return mutateFinding(db, locator, scope, (findingId) => deferFinding(db, findingId, input));
}

export function fixFindingByLocator(
  db: SqliteDatabase,
  locator: string,
  input: FixFindingInput,
  scope: LocatorScope,
): FindingDetail {
  return mutateFinding(db, locator, scope, (findingId) => fixFinding(db, findingId, input));
}

export function reopenFindingByLocator(
  db: SqliteDatabase,
  locator: string,
  input: LifecycleMutationInput & { reason: string },
  scope: LocatorScope,
): FindingDetail {
  return mutateFinding(db, locator, scope, (findingId) => reopenFinding(db, findingId, input));
}

export function isUnresolvedFinding(status: FindingRecord["status"]): boolean {
  return isActionableStatus(status);
}

export { LocatorAmbiguousError, LocatorNotFoundError };

function toFindingListItem(db: SqliteDatabase, finding: FindingRecord): FindingListItem {
  const counts = countObservationsByFindingIds(db, [finding.id]);
  return {
    finding,
    observation: getLatestObservationForFinding(db, finding.id) ?? null,
    occurrence_count: counts.get(finding.id) ?? 0,
  };
}

function toFindingDetail(
  db: SqliteDatabase,
  finding: FindingRecord,
  reviewId?: string,
): FindingDetail {
  const counts = countObservationsByFindingIds(db, [finding.id]);
  return {
    finding,
    observation:
      (reviewId === undefined
        ? getLatestObservationForFinding(db, finding.id)
        : getObservationForReviewAndFinding(db, reviewId, finding.id)) ?? null,
    events: listFindingEvents(db, finding.id),
    occurrence_count: counts.get(finding.id) ?? 0,
  };
}
