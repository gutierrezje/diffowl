import type { SqliteDatabase } from "./sqlite.js";
import { InvalidFindingTransitionError, runInTransaction } from "./db.js";
import { insertFindingEvent } from "./repositories/events.js";
import { getFindingById, updateFinding } from "./repositories/findings.js";
import type { FindingRecord, FixFindingInput, LifecycleMutationInput } from "./types.js";

export function dismissFinding(
  db: SqliteDatabase,
  findingId: string,
  input: LifecycleMutationInput & { reason: string },
): FindingRecord {
  return runInTransaction(db, () =>
    transitionFinding(db, findingId, {
      allowedFrom: ["open", "regressed"],
      to: "dismissed",
      eventType: "dismissed",
      actor: input.actor,
      reason: input.reason,
      commitRef: input.commitRef ?? null,
    }),
  );
}

export function deferFinding(
  db: SqliteDatabase,
  findingId: string,
  input: LifecycleMutationInput & { reason: string },
): FindingRecord {
  return runInTransaction(db, () =>
    transitionFinding(db, findingId, {
      allowedFrom: ["open", "regressed"],
      to: "deferred",
      eventType: "deferred",
      actor: input.actor,
      reason: input.reason,
      commitRef: input.commitRef ?? null,
    }),
  );
}

export function fixFinding(
  db: SqliteDatabase,
  findingId: string,
  input: FixFindingInput,
): FindingRecord {
  return runInTransaction(db, () => {
    const finding = requireFinding(db, findingId);
    assertTransition(finding.status, ["open", "regressed"], "fixed");

    const updated = updateFinding(db, findingId, {
      status: "fixed",
      lastReviewId: finding.lastReviewId,
    });

    insertFindingEvent(db, {
      findingId,
      eventType: "fixed",
      actor: input.actor,
      reason: input.note,
      commitRef: input.commitRef ?? null,
      verification: input.verifiedBy,
    });

    return updated;
  });
}

export function reopenFinding(
  db: SqliteDatabase,
  findingId: string,
  input: LifecycleMutationInput & { reason: string },
): FindingRecord {
  // Deferred findings block readiness, so reopen is their only route back to fix or dismiss.
  return runInTransaction(db, () =>
    transitionFinding(db, findingId, {
      allowedFrom: ["fixed", "deferred"],
      to: "open",
      eventType: "reopened",
      actor: input.actor,
      reason: input.reason,
      commitRef: input.commitRef ?? null,
    }),
  );
}

function transitionFinding(
  db: SqliteDatabase,
  findingId: string,
  options: {
    allowedFrom: FindingRecord["status"][];
    to: FindingRecord["status"];
    eventType: "dismissed" | "deferred" | "reopened";
    actor: LifecycleMutationInput["actor"];
    reason: string;
    commitRef: string | null;
  },
): FindingRecord {
  const finding = requireFinding(db, findingId);
  assertTransition(finding.status, options.allowedFrom, options.to);

  const updated = updateFinding(db, findingId, {
    status: options.to,
    lastReviewId: finding.lastReviewId,
  });

  insertFindingEvent(db, {
    findingId,
    eventType: options.eventType,
    actor: options.actor,
    reason: options.reason,
    commitRef: options.commitRef,
  });

  return updated;
}

function requireFinding(db: SqliteDatabase, findingId: string): FindingRecord {
  const finding = getFindingById(db, findingId);
  if (!finding) {
    throw new InvalidFindingTransitionError(`Finding ${findingId} was not found.`);
  }
  return finding;
}

function assertTransition(
  current: FindingRecord["status"],
  allowedFrom: FindingRecord["status"][],
  target: FindingRecord["status"],
): void {
  if (!allowedFrom.includes(current)) {
    throw new InvalidFindingTransitionError(
      `Cannot transition finding from ${current} to ${target}.`,
    );
  }
}
