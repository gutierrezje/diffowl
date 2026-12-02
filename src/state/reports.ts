import { statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { readStateSnapshot } from "./read-snapshot.js";
import { listPublishedReportsForCommit } from "./repositories/reviews.js";

export async function getReportsForCommit(stateDir: string, commit: string) {
  const records = await readStateSnapshot(stateDir, (db) =>
    listPublishedReportsForCommit(db, commit),
  );
  return (records ?? []).map(({ report_path: recordedPath, ...report }) => ({
    ...report,
    recorded_path: recordedPath,
    ...locateReport(stateDir, recordedPath),
  }));
}

export function locateReport(stateDir: string, recordedPath: string) {
  const recorded = resolve(dirname(stateDir), recordedPath);
  const shared = join(stateDir, "reviews", basename(recorded));
  const archived = join(stateDir, "reviews", "resolved", basename(recorded));
  if (statSync(recorded, { throwIfNoEntry: false })?.isFile()) {
    return { report_path: recorded, location: recorded === archived ? "archived" : "recorded" };
  }
  if (shared !== recorded && statSync(shared, { throwIfNoEntry: false })?.isFile()) {
    return { report_path: shared, location: "relocated" };
  }
  if (archived !== recorded && statSync(archived, { throwIfNoEntry: false })?.isFile()) {
    return { report_path: archived, location: "archived" };
  }
  return { report_path: null, location: "missing" };
}
