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
    "inspect-failure": "Inspect the failed review execution, retry its target, then query again.",
    "commit-or-restore": "Commit or restore local changes, then query readiness again.",
    "disposition-findings":
      result.blockers.untracked > 0
        ? "Inspect any listed IDs and report the untracked blockers."
        : "Inspect each finding and record a fix or dismissal. Reopen deferred findings first.",
    "acknowledge-policy-change":
      "Ask the user to review the policy change and run the exact diffowl policy accept command above in a terminal. Do not change or accept the policy yourself.",
    "repair-dependency": "Correct the reported read failure, then query readiness again.",
  } satisfies Record<ReadinessResult["next_action"], string>;
  lines.push(`Next: ${next[result.next_action]}`);
  return lines.join("\n");
}
