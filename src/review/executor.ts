import { parseBackendModel, reviewBackends } from "./backend-selection.js";
import type { ReviewAssignment } from "./provenance.js";
import { reasoningVariant } from "./reasoning.js";
import type { AssignedReviewExecutor, ReviewExecutor } from "./types.js";

export function createSelectedReviewExecutor(
  assignment: ReviewAssignment,
  adapter?: ReviewExecutor,
): AssignedReviewExecutor {
  const { backend, requestedModel, source } = assignment.selection;
  parseBackendModel(backend, requestedModel);
  return {
    assignment,
    async execute(options) {
      const selected = adapter ?? (await reviewBackends[backend].create(assignment));
      const result = await selected.execute(options);
      return {
        ...result,
        runtimeProvenance: {
          cohortId: assignment.cohortId,
          reviewerId: assignment.reviewerId,
          role: assignment.role,
          backend,
          requestedModel,
          effectiveModel: result.effectiveModel ?? null,
          preferenceSource: source,
          reasoningEffort: reasoningVariant(assignment.reasoning) ?? null,
          sessionId: result.review.sessionId,
          terminalOutcome: "completed",
        },
      };
    },
  };
}
