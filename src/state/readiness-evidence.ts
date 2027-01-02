import { z } from "zod";
import { ReviewBackendSchema } from "../review/backend-selection.js";
import type { SqliteDatabase } from "./sqlite.js";
import { getReviewOperationById } from "./repositories/review-operations.js";
import { getReviewExecutionById } from "./repositories/review-executions.js";
import type { ReviewContextManifest } from "../review/operation.js";

const CoverageRowSchema = z.object({
  id: z.string(),
  operationId: z.string(),
  sourceExecutionId: z.string().nullable(),
  createdAt: z.string(),
  targetKind: z.enum(["base", "commit", "last-commit", "staged"]),
  baseCommit: z.string().nullable(),
  mergeBaseCommit: z.string().nullable(),
  headCommit: z.string().nullable(),
  policySha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  inputVerified: z.union([z.literal(0), z.literal(1)]).nullable(),
  untrackedActionableCount: z.number().int().nonnegative().nullable(),
  /**
   * A coverage row is saved with its review. Before schema 8 there was none, and a review was
   * published once DiffOwl had stored the path of its Markdown report.
   */
  published: z.union([z.literal(0), z.literal(1)]),
  skippedReason: z.string().nullable(),
  outcome: z.string().nullable(),
  /** Null when no reviewer ran or an old execution did not record it. */
  backend: ReviewBackendSchema.nullable(),
  /** The model that the backend reported, or else the one it was asked for. */
  model: z.string().nullable(),
});
export type CoverageReview = z.output<typeof CoverageRowSchema> & {
  contextManifest: ReviewContextManifest | null;
};

const FindingRowSchema = z.object({
  id: z.string(),
  status: z.enum(["open", "regressed", "deferred", "fixed", "dismissed"]),
  severity: z.enum(["error", "warning", "info"]),
  title: z.string(),
  file: z.string(),
  line: z.number().int(),
  evidence: z.string().nullable(),
  observationId: z.number().int(),
  reviewId: z.string(),
  eventId: z.number().int().nullable(),
  statusReason: z.string().nullable(),
  /** The commit that the latest decision about the finding was made on. */
  statusCommit: z.string().nullable(),
  decidedAt: z.string().nullable(),
  reportedAt: z.string(),
  headCommit: z.string().nullable(),
  /** Where the diff that the review read starts. */
  fromCommit: z.string().nullable(),
  targetKind: z.string(),
});

export type ReadinessEvidence = ReturnType<typeof readReadinessEvidence>;

export function readReadinessEvidence(db: SqliteDatabase) {
  return {
    reviews: readCoverageReviews(db),
    executions: db
      .prepare("SELECT id FROM review_executions ORDER BY created_at DESC, id DESC")
      .all()
      .map((row) => {
        const id = z.object({ id: z.string() }).parse(row).id;
        const execution = getReviewExecutionById(db, id);
        if (execution === undefined) throw new Error(`Missing review execution ${id}.`);
        const operation = getReviewOperationById(db, execution.operationId);
        if (operation === undefined)
          throw new Error(`Missing review operation ${execution.operationId}.`);
        return {
          id,
          input: operation.input,
          createdAt: execution.createdAt,
          updatedAt: execution.updatedAt,
          outcome: execution.terminalOutcome,
          ownerLease: execution.ownerLease,
          telemetry: execution.telemetry,
        };
      }),
    findings: db
      .prepare(`SELECT f.id, f.status, obs.severity, obs.title, obs.file, obs.line, obs.evidence, obs.id AS observationId, obs.review_id AS reviewId,
      lifecycle.eventId, event.reason AS statusReason, event.commit_ref AS statusCommit, event.created_at AS decidedAt, r.created_at AS reportedAt, o.head_commit AS headCommit,
      COALESCE(o.merge_base_commit, o.base_commit) AS fromCommit, o.target_kind AS targetKind
      FROM finding_observations obs JOIN findings f ON f.id = obs.finding_id
      LEFT JOIN (
        SELECT finding_id, MAX(id) AS eventId FROM finding_events
        WHERE event_type <> 'observed' GROUP BY finding_id
      ) lifecycle ON lifecycle.finding_id = f.id
      LEFT JOIN finding_events event ON event.id = lifecycle.eventId
      JOIN reviews r ON r.id = obs.review_id JOIN review_operations o ON o.id = r.operation_id
      ORDER BY obs.id DESC`)
      .all()
      .map((row) => FindingRowSchema.parse(row)),
  };
}

export function readCoverageReviews(db: SqliteDatabase): CoverageReview[] {
  const reviews = db
    .prepare(`SELECT r.id, r.operation_id AS operationId, r.source_execution_id AS sourceExecutionId, r.created_at AS createdAt,
    o.target_kind AS targetKind, o.base_commit AS baseCommit, o.merge_base_commit AS mergeBaseCommit,
    o.head_commit AS headCommit, c.policy_sha256 AS policySha256, c.input_verified AS inputVerified,
    c.untracked_actionable_count AS untrackedActionableCount,
    (c.review_id IS NOT NULL OR r.report_path IS NOT NULL) AS published,
    r.skipped_reason AS skippedReason, e.terminal_outcome AS outcome,
    e.backend, COALESCE(e.effective_model, e.requested_model) AS model
    FROM reviews r JOIN review_operations o ON o.id = r.operation_id
    LEFT JOIN review_coverage c ON c.review_id = r.id
    LEFT JOIN review_executions e ON e.id = r.source_execution_id
    ORDER BY r.created_at DESC, r.id DESC`)
    .all()
    .map((row) => CoverageRowSchema.parse(row));
  return reviews.map((review) => {
    const operation = getReviewOperationById(db, review.operationId);
    if (operation === undefined) throw new Error(`Missing review operation ${review.operationId}.`);
    return { ...review, contextManifest: operation.contextManifest };
  });
}
