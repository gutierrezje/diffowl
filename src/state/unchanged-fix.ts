import { readCommitTrees } from "../git/diff.js";
import {
  isUnresolvedFinding,
  requireFindingDetail,
  withFindingDatabase,
} from "./findings-query.js";
import type { LocatorScope } from "./findings-query.js";
import { listReportedCommits } from "./repositories/observations.js";

/**
 * Refuses to call a finding fixed in code that a review reported it in, and returns the ID of the
 * finding it checked. Compares every file, so that a fix outside the reviewed files still counts.
 * A report from a staged review, or from a commit that Git has deleted, leaves nothing to compare
 * with.
 */
export async function refuseUnchangedFix(options: {
  stateDir: string;
  projectRoot: string;
  locator: string;
  scope: LocatorScope;
  /** The commit that the caller says contains the fix, when it is not HEAD. */
  named: { ref: string; commit: string } | null;
}): Promise<string> {
  const { scope, named } = options;
  const { findingId, reported } = await withFindingDatabase(options.stateDir, (db) => {
    const { finding } = requireFindingDetail(db, options.locator, scope);
    return {
      findingId: finding.id,
      reported: isUnresolvedFinding(finding.status) ? listReportedCommits(db, finding.id) : [],
    };
  });
  const fixes = [
    ...(scope.head ? [{ ref: "HEAD", commit: scope.head }] : []),
    ...(named ? [named] : []),
  ];
  const trees = await readCommitTrees(
    [...reported, ...fixes.map(({ commit }) => commit)],
    options.projectRoot,
  );
  for (const { ref, commit } of fixes) {
    const tree = trees.get(commit);
    const same = tree && reported.find((candidate) => trees.get(candidate) === tree);
    if (!same) continue;
    throw new Error(
      `${ref} has the same files as ${same.slice(0, 12)}, where a review reported this finding. Commit the fix, then run diffowl findings fix ${findingId}. If the finding is wrong, dismiss it instead.`,
    );
  }
  return findingId;
}
