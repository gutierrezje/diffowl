import { z } from "zod";
import { ReviewUsageSchema, ReviewUsageTokensSchema } from "./usage.js";

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * What a review execution ran with, for telling whether two executions are comparable.
 * `null` means the fact was not observed. An adapter never fills it in from the request.
 *
 * These objects deliberately are not `.strict()`: parsing drops any field not declared here, so
 * an adapter cannot store a prompt, credential, or raw provider response by passing it along.
 */
export const ReviewExecutionEvidenceSchema = z.object({
  /** Backend CLI or server version. */
  runtimeVersion: z.string().nullable(),
  /** Version of the DiffOwl adapter that drove the backend. */
  adapterVersion: z.string().nullable(),
  /** Everything the adapter sent as instructions and prompt on the first attempt. */
  promptSha256: Sha256Schema.nullable(),
  policySha256: Sha256Schema.nullable(),
  structuredOutput: z.object({
    attempts: z.number().int().nonnegative().nullable(),
    /** `null` with known `attempts` means no attempt was accepted. */
    acceptedAttempt: z.number().int().positive().nullable(),
  }),
  usage: ReviewUsageSchema.extend({
    tokens: ReviewUsageTokensSchema.extend({
      cache: z.object({ read: z.number(), write: z.number().nullable() }),
    }),
  }).nullable(),
});

export type ReviewExecutionEvidence = z.output<typeof ReviewExecutionEvidenceSchema>;

export const UNKNOWN_REVIEW_EXECUTION_EVIDENCE: ReviewExecutionEvidence = {
  runtimeVersion: null,
  adapterVersion: null,
  promptSha256: null,
  policySha256: null,
  structuredOutput: { attempts: null, acceptedAttempt: null },
  usage: null,
};
