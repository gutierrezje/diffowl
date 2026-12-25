import { readCommitTrees } from "../git/diff.js";
import { runInTransaction } from "./db.js";
import {
  fixFindingByLocator,
  requireFindingDetail,
  withFindingDatabase,
} from "./findings-query.js";
import type { FindingDetail, LocatorScope } from "./findings-query.js";
import { listReportedCommits } from "./repositories/observations.js";
import type { FindingActor } from "./types.js";

/**
 * Marks a finding fixed, unless the code is the same as when a review reported it. Compares every
 * file, so that a fix outside the reviewed files still counts. A report from a staged review, or
 * from a commit that Git has deleted, leaves nothing to compare with.
 */
export async function recordFix(options: {
  stateDir: string;
  projectRoot: string;
  locator: string;
  scope: LocatorScope;
  /** The commit that the caller says contains the fix, when it is not HEAD. */
  named: { ref: string; commit: string } | null;
  actor: FindingActor;
  note: string;
  verifiedBy: string[];
}): Promise<FindingDetail> {
  const { stateDir, scope, named, actor, note, verifiedBy } = options;
  const { findingId, reported } = await withFindingDatabase(stateDir, (db) => {
    const { finding } = requireFindingDetail(db, options.locator, scope);
    return { findingId: finding.id, reported: listReportedCommits(db, finding.id) };
  });
  const fixes = [
    ...(scope.head ? [{ ref: "HEAD", commit: scope.head }] : []),
    ...(named ? [named] : []),
  ];
  const trees = await readCommitTrees(
    [...reported, ...fixes.map(({ commit }) => commit)],
    options.projectRoot,
  );
  const input = { actor, note, verifiedBy, commitRef: named?.commit ?? scope.head };

  return withFindingDatabase(stateDir, (db) =>
    runInTransaction(db, () => {
      // Throwing below undoes this. It goes first so that a finding that cannot be fixed says so.
      const detail = fixFindingByLocator(db, findingId, input, scope);
      if (reported.length > 0 && fixes.length === 0) {
        throw new Error(
          `A review reported this finding in committed code, but the current branch has no commit. Commit the fix, then run diffowl findings fix ${findingId}.`,
        );
      }
      for (const { ref, commit } of fixes) {
        const tree = trees.get(commit);
        if (!tree) throw new Error(`Git cannot read the files in ${ref}.`);
        const same = reported.find((candidate) => trees.get(candidate) === tree);
        if (!same) continue;
        throw new Error(
          `${ref} has the same files as ${same.slice(0, 12)}, where a review reported this finding. Commit the fix, then run diffowl findings fix ${findingId}. If the finding is wrong, dismiss it instead.`,
        );
      }
      // Git ran outside the transaction, so a review may have finished since the first read.
      if (listReportedCommits(db, findingId).some((commit) => !reported.includes(commit))) {
        throw new Error(
          `A review reported this finding again while you were recording the fix. Read it with diffowl findings show ${findingId}, then try again.`,
        );
      }
      return detail;
    }),
  );
}
