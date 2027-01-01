import { z } from "zod";
import type { SqliteDatabase } from "../sqlite.js";
import type { FindingObservationRecord, InsertObservationInput } from "../types.js";

const insertObservationStatement = (db: SqliteDatabase) =>
  db.prepare(`
    INSERT INTO finding_observations (
      review_id,
      finding_id,
      file,
      line,
      severity,
      confidence,
      title,
      body,
      evidence,
      symbol_key,
      ordinal,
      classification
    ) VALUES (
      @reviewId,
      @findingId,
      @file,
      @line,
      @severity,
      @confidence,
      @title,
      @body,
      @evidence,
      @symbolKey,
      @ordinal,
      @classification
    )
  `);

const getObservationStatement = (db: SqliteDatabase) =>
  db.prepare(`
    SELECT
      id,
      review_id AS reviewId,
      finding_id AS findingId,
      file,
      line,
      severity,
      confidence,
      title,
      body,
      evidence,
      symbol_key AS symbolKey,
      ordinal,
      classification
    FROM finding_observations
    WHERE review_id = ? AND finding_id = ?
  `);

const ObservationRowSchema = z.object({
  id: z.number(),
  reviewId: z.string(),
  findingId: z.string(),
  file: z.string(),
  line: z.number(),
  severity: z.enum(["error", "warning", "info"]),
  confidence: z.enum(["low", "medium", "high"]),
  title: z.string(),
  body: z.string(),
  evidence: z.string().nullable(),
  symbolKey: z.string().nullable(),
  ordinal: z.number(),
  classification: z.enum(["new", "existing", "regressed"]),
});

export function insertObservation(
  db: SqliteDatabase,
  input: InsertObservationInput,
): FindingObservationRecord {
  insertObservationStatement(db).run({
    reviewId: input.reviewId,
    findingId: input.findingId,
    file: input.file,
    line: input.line,
    severity: input.severity,
    confidence: input.confidence,
    title: input.title,
    body: input.body,
    evidence: input.evidence ?? null,
    symbolKey: input.symbolKey,
    ordinal: input.ordinal,
    classification: input.classification,
  });

  const row = getObservationStatement(db).get(input.reviewId, input.findingId);
  const observation = row === undefined ? undefined : ObservationRowSchema.parse(row);
  if (!observation) {
    throw new Error(`Failed to load observation for review ${input.reviewId}.`);
  }

  return observation;
}

export function listObservationsForReview(
  db: SqliteDatabase,
  reviewId: string,
): FindingObservationRecord[] {
  return db
    .prepare(`
      SELECT
        id,
        review_id AS reviewId,
        finding_id AS findingId,
        file,
        line,
        severity,
        confidence,
        title,
        body,
        evidence,
        symbol_key AS symbolKey,
        ordinal,
        classification
      FROM finding_observations
      WHERE review_id = ?
      ORDER BY ordinal ASC
    `)
    .all(reviewId)
    .map((row) => ObservationRowSchema.parse(row));
}

/**
 * Finding IDs in the order the review's report numbers them under "Issues Found".
 *
 * A review hides a finding that was dismissed or deferred when it was observed. Its
 * observation is stored without that flag, so it is recovered from the append-only
 * event log: the last lifecycle event before the review's `observed` event gives the
 * status at observation time. Every status change writes one of these events.
 */
export function listReportedFindingIds(db: SqliteDatabase, reviewId: string): string[] {
  return db
    .prepare(`
      SELECT obs.finding_id AS findingId
      FROM finding_observations AS obs
      JOIN finding_events AS seen
        ON seen.finding_id = obs.finding_id
       AND seen.review_id = obs.review_id
       AND seen.event_type = 'observed'
      WHERE obs.review_id = ?
        AND COALESCE((
          SELECT prior.event_type
          FROM finding_events AS prior
          WHERE prior.finding_id = obs.finding_id
            AND prior.id < seen.id
            AND prior.event_type IN ('dismissed', 'deferred', 'fixed', 'reopened', 'regressed')
          ORDER BY prior.id DESC
          LIMIT 1
        ), 'open') NOT IN ('dismissed', 'deferred')
      ORDER BY obs.ordinal ASC
    `)
    .all(reviewId)
    .map((row) => z.object({ findingId: z.string() }).parse(row).findingId);
}

/** The commits whose code a review reported the finding in. Staged reviews have none. */
export function listReportedCommits(db: SqliteDatabase, findingId: string): string[] {
  return db
    .prepare(`
      SELECT DISTINCT op.head_commit AS headCommit
      FROM finding_observations AS obs
      JOIN reviews ON reviews.id = obs.review_id
      JOIN review_operations AS op ON op.id = reviews.operation_id
      WHERE obs.finding_id = ? AND op.head_commit IS NOT NULL
    `)
    .all(findingId)
    .map((row) => z.object({ headCommit: z.string() }).parse(row).headCommit);
}

export function getObservationById(
  db: SqliteDatabase,
  observationId: number,
): FindingObservationRecord | undefined {
  const row = db
    .prepare(`
      SELECT
        id,
        review_id AS reviewId,
        finding_id AS findingId,
        file,
        line,
        severity,
        confidence,
        title,
        body,
        evidence,
        symbol_key AS symbolKey,
        ordinal,
        classification
      FROM finding_observations
      WHERE id = ?
    `)
    .get(observationId);
  return row === undefined ? undefined : ObservationRowSchema.parse(row);
}

export function getObservationForReviewAndFinding(
  db: SqliteDatabase,
  reviewId: string,
  findingId: string,
): FindingObservationRecord | undefined {
  const row = getObservationStatement(db).get(reviewId, findingId);
  return row === undefined ? undefined : ObservationRowSchema.parse(row);
}

export function countObservationsByFindingIds(
  db: SqliteDatabase,
  findingIds: string[],
): Map<string, number> {
  const counts = new Map<string, number>();
  if (findingIds.length === 0) {
    return counts;
  }

  const placeholders = findingIds.map(() => "?").join(", ");
  const rows = db
    .prepare(`
      SELECT finding_id AS findingId, COUNT(*) AS count
      FROM finding_observations
      WHERE finding_id IN (${placeholders})
      GROUP BY finding_id
    `)
    .all(...findingIds)
    .map((row) => z.object({ findingId: z.string(), count: z.number() }).parse(row));

  for (const row of rows) {
    counts.set(row.findingId, row.count);
  }
  return counts;
}

export function getLatestObservationForFinding(
  db: SqliteDatabase,
  findingId: string,
): FindingObservationRecord | undefined {
  const row = db
    .prepare(`
      SELECT
        id,
        review_id AS reviewId,
        finding_id AS findingId,
        file,
        line,
        severity,
        confidence,
        title,
        body,
        evidence,
        symbol_key AS symbolKey,
        ordinal,
        classification
      FROM finding_observations
      WHERE finding_id = ?
      ORDER BY id DESC
      LIMIT 1
    `)
    .get(findingId);
  return row === undefined ? undefined : ObservationRowSchema.parse(row);
}
