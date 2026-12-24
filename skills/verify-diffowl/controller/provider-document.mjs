import { z } from "zod";

const ReviewDocumentSchema = z.object({
  schema_version: z.number().int().min(6),
  review: z.object({
    id: z.string().min(1),
    backend: z.enum(["codex", "opencode"]),
    requested_model: z.string(),
    effective_model: z.string().nullable(),
    target: z.object({ kind: z.enum(["staged", "commit", "last-commit", "base"]) }),
    session_id: z.string(),
    status: z.enum(["open", "advisory", "resolved", "skipped"]),
  }),
  findings: z.array(z.object({ severity: z.string(), location: z.object({ file: z.string() }) })),
});

export function parseReviewDocument(text) {
  try {
    const parsed = ReviewDocumentSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
