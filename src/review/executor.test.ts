import { expect, it } from "vitest";
import { DiffOwlConfigSchema } from "../config.js";
import { createSelectedReviewExecutor } from "./executor.js";
import { createSingleReviewAssignment } from "./provenance.js";
import { backendNames, reviewBackends } from "./backend-selection.js";

it.each(backendNames)("keeps the %s request separate from backend evidence", async (backend) => {
  const requestedModel = reviewBackends[backend].example;
  const assignment = createSingleReviewAssignment(
    { backend, requestedModel, source: { backend: "command", model: "local" } },
    { kind: "variant", value: "high" },
  );
  expect(createSelectedReviewExecutor(assignment).assignment).toEqual(assignment);
  for (const evidence of [{}, { effectiveModel: "observed-model" }]) {
    const executor = createSelectedReviewExecutor(assignment, {
      async execute() {
        return {
          review: { report: { summary: "No findings.", findings: [] }, sessionId: "session" },
          timings: [],
          ...evidence,
        };
      },
    });
    const result = await executor.execute({
      review: {
        config: DiffOwlConfigSchema.parse({}),
        target: { kind: "last-commit" },
        directory: "/repo",
        depth: "default",
      },
    });
    expect(result.runtimeProvenance).toEqual({
      cohortId: null,
      reviewerId: "single",
      role: "single",
      backend,
      requestedModel,
      effectiveModel: evidence.effectiveModel ?? null,
      preferenceSource: { backend: "command", model: "local" },
      reasoningEffort: "high",
      sessionId: "session",
      terminalOutcome: "completed",
    });
  }
});

it("rejects an invalid selection before a provider can start", () => {
  expect(() =>
    createSelectedReviewExecutor(
      createSingleReviewAssignment(
        {
          backend: "opencode",
          requestedModel: "missing-provider",
          source: { backend: "command", model: "command" },
        },
        { kind: "backend-default" },
      ),
    ),
  ).toThrow("provider/model");
});
