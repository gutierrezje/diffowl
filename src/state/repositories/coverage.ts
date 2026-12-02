import { z } from "zod";
import type { ReviewCoverageEvidence } from "../../review/coverage.js";
import type { SqliteDatabase } from "../sqlite.js";

export const ReviewCoverageEvidenceSchema = z.object({
  policySha256: z.string().regex(/^[0-9a-f]{64}$/),
  inputVerified: z.boolean(),
  untrackedActionableCount: z.number().int().nonnegative(),
});

/** Untracked findings the review reported as actionable, or null for reviews without coverage evidence. */
export function getUntrackedActionableCount(db: SqliteDatabase, reviewId: string): number | null {
  const row = db
    .prepare(`SELECT untracked_actionable_count AS count FROM review_coverage WHERE review_id = ?`)
    .get(reviewId);
  return row === undefined ? null : z.object({ count: z.number().int() }).parse(row).count;
}

export function insertReviewCoverage(
  db: SqliteDatabase,
  reviewId: string,
  evidence: ReviewCoverageEvidence,
): void {
  const proof = ReviewCoverageEvidenceSchema.parse(evidence);
  db.prepare(`INSERT INTO review_coverage (review_id, policy_sha256, input_verified, untracked_actionable_count)
    VALUES (?, ?, ?, ?)`).run(
    reviewId,
    proof.policySha256,
    Number(proof.inputVerified),
    proof.untrackedActionableCount,
  );
}
