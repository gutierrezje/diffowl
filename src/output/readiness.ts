import type { ReadinessResult } from "../review/readiness.js";

export function renderReadiness(result: ReadinessResult): string {
  const lines = [
    result.result === "ready"
      ? "Ready for handoff."
      : result.result === "error"
        ? "Readiness could not be determined."
        : `Not ready: ${result.reason.replaceAll("-", " ")}.`,
  ];
  if (result.target !== null)
    lines.push(
      `Base ${result.target.base_commit.slice(0, 12)} → HEAD ${result.target.head_commit.slice(0, 12)}`,
    );
  if (result.coverage.checkpoint_review_id !== null) {
    lines.push(
      `Coverage: ${result.coverage.checkpoint_review_id}; ${result.coverage.repair_review_ids.length} repair review(s).`,
    );
    const { replayed_from: replayed } = result.coverage;
    if (replayed !== undefined) {
      const reviewed = replayed.head_commit.slice(0, 12);
      const reviewedBase = replayed.base_commit?.slice(0, 12) ?? "an unknown commit";
      const sameBase =
        replayed.base_commit === result.target?.base_commit &&
        replayed.merge_base_commit === result.target?.merge_base_commit;
      lines.push(
        `  That review read ${reviewed} against base ${reviewedBase}.${sameBase ? "" : " It did not read newer base code."}`,
      );
    }
  }
  for (const finding of result.pre_existing_findings ?? []) {
    lines.push(`Verified pre-existing (${finding.status}): ${finding.id} ${finding.issue}`);
  }
  const count = result.blocking_findings.length + result.blockers.untracked;
  if (count > 0) lines.push(`Blocking findings: ${count}`);
  for (const finding of result.blocking_findings) {
    lines.push(`  ${finding.status}: diffowl findings show ${finding.id}`);
  }
  if (result.blockers.untracked > 0) {
    lines.push(`  untracked: ${result.blockers.untracked} without a finding ID`);
  }
  if (result.diagnostic !== null) lines.push(result.diagnostic);
  const next = {
    handoff: "Hand off this committed snapshot.",
    "review-branch":
      "Resolve any input-coverage diagnostic first. Run a full branch review with diffowl review --base <base-ref>.",
    "review-uncovered-change": "Review the uncovered repair commits or run a full branch review.",
    wait: "Wait for the pending review, then query readiness again.",
    "inspect-failure": inspectFailureNextStep(result.failure),
    "commit-or-restore": "Commit or restore local changes, then query readiness again.",
    "disposition-findings":
      result.blockers.untracked > 0
        ? "Inspect any listed IDs and report the untracked blockers."
        : "Inspect each finding. Reopen deferred findings before a fix or dismissal. For a tracked failure reproduced on both revisions, use diffowl findings verify-pre-existing.",
    "acknowledge-policy-change":
      "Ask the user to review the policy change and run the exact diffowl policy accept command above in a terminal. Do not change or accept the policy yourself.",
    "repair-dependency": "Correct the reported read failure, then query readiness again.",
  } satisfies Record<ReadinessResult["next_action"], string>;
  lines.push(`Next: ${next[result.next_action]}`);
  return lines.join("\n");
}

function inspectFailureNextStep(failure: ReadinessResult["failure"]): string {
  switch (failure?.kind) {
    case "failed-execution":
      return "Match the execution ID and last phase above to runner output. Repair the cause, retry the target if needed, then query again.";
    case "abandoned-runner":
      return "Confirm the runner stopped, retry the target if needed, then query again.";
    case "missing-publication":
      return "Inspect publication for the completed execution above. If no review was saved, retry its target and query again.";
    case "failed-hook":
      return "Check diffowl hook status --format json for queue state and .diffowl/hook.log for output. Hook status does not show the cause yet (see #247). Retry the commit if needed, then query again.";
    case undefined:
      return "Inspect the failure evidence above, repair its cause, retry the target if needed, then query again.";
  }
}
