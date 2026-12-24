import { pathExists } from "./system.mjs";

export async function inspectPersistedProviderState(databasePath, expected) {
  if (!(await pathExists(databasePath))) {
    return { present: false, agrees: false, row: null, inspectionError: null };
  }

  let database;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    database = new DatabaseSync(databasePath, { readOnly: true });
    const row = expected.sessionId
      ? database
          .prepare(
            `SELECT
              execution.backend,
              execution.requested_model AS requestedModel,
              execution.effective_model AS effectiveModel,
              execution.session_id AS sessionId,
              execution.terminal_outcome AS terminalOutcome,
              operation.target_kind AS targetKind,
              review.id AS reviewId
            FROM review_executions AS execution
            JOIN review_operations AS operation ON operation.id = execution.operation_id
            LEFT JOIN reviews AS review ON review.source_execution_id = execution.id
            WHERE execution.backend = ? AND execution.session_id = ?
            ORDER BY execution.created_at DESC
            LIMIT 1`,
          )
          .get(expected.backend, expected.sessionId)
      : database
          .prepare(
            `SELECT
              execution.backend,
              execution.requested_model AS requestedModel,
              execution.effective_model AS effectiveModel,
              execution.session_id AS sessionId,
              execution.terminal_outcome AS terminalOutcome,
              operation.target_kind AS targetKind,
              review.id AS reviewId
            FROM review_executions AS execution
            JOIN review_operations AS operation ON operation.id = execution.operation_id
            LEFT JOIN reviews AS review ON review.source_execution_id = execution.id
            WHERE execution.backend = ? AND execution.requested_model = ?
            ORDER BY execution.created_at DESC
            LIMIT 1`,
          )
          .get(expected.backend, expected.requestedModel);
    const agrees =
      row?.backend === expected.backend &&
      row?.requestedModel === expected.requestedModel &&
      row?.effectiveModel === expected.effectiveModel &&
      (expected.sessionId === null || row?.sessionId === expected.sessionId) &&
      row?.terminalOutcome === expected.terminalOutcome &&
      row?.targetKind === expected.targetKind &&
      (row?.reviewId ?? null) === expected.reviewId;
    return {
      present: true,
      agrees,
      row: row ? { ...row } : null,
      inspectionError: null,
    };
  } catch (error) {
    return {
      present: true,
      agrees: false,
      row: null,
      inspectionError: error instanceof Error ? error.message : String(error),
    };
  } finally {
    database?.close();
  }
}
