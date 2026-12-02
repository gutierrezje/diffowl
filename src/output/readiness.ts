import type { ReadinessOptions, ReadinessResult } from "../review/readiness.js";

export function renderReadiness(
  result: ReadinessResult,
  depth?: ReadinessOptions["depth"],
): string {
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
  const count = Object.values(result.blockers).reduce((sum, value) => sum + value, 0);
  if (count > 0) lines.push(`Blocking findings: ${count}.`);
  for (const finding of result.blocking_findings) {
    lines.push(`  ${finding.status}: diffowl findings show ${finding.id}`);
  }
  if (result.blockers.untracked > 0) {
    lines.push(
      `  ${result.blockers.untracked} untracked. These findings have no durable ID for a disposition.`,
    );
  }
  if (result.diagnostic !== null && result.next_action === "review-branch") {
    lines.push(`Next: ${result.diagnostic}`);
    return lines.join("\n");
  }
  if (result.diagnostic !== null) lines.push(result.diagnostic);
  const next = {
    handoff: "Hand off this committed snapshot.",
    "review-branch": "Run a full branch review from this clean checkout.",
    "review-uncovered-change": "Review each uncovered commit from a clean checkout at that commit.",
    wait: "Run the same readiness command with --wait 60 to wait up to a minute for the pending review.",
    "inspect-failure": "Inspect the failed review execution, retry its target, then query again.",
    "commit-or-restore": "Commit or restore local changes, then query readiness again.",
    "disposition-findings": "Inspect findings and record an explicit fix or dismissal.",
    "acknowledge-policy-change":
      "Ask the user to review the policy change and run the exact diffowl policy accept command above in a terminal. Do not change or accept the policy yourself.",
    "repair-dependency": "Correct the reported read failure, then query readiness again.",
  } satisfies Record<ReadinessResult["next_action"], string>;
  lines.push(`Next: ${next[result.next_action]}`);
  const depthOption = depth === undefined ? "" : ` --depth ${depth}`;
  if (result.next_action === "review-branch" && result.target !== null) {
    lines.push(`  diffowl review --base ${result.target.base_commit}${depthOption}`);
  }
  if (result.next_action === "review-uncovered-change") {
    const gaps = result.coverage.uncovered_commits;
    if (gaps.some((commit) => commit !== result.target?.head_commit)) {
      lines.push(
        "Use a detached linked worktree for historical commits. Recheck readiness in the original checkout between reviews.",
      );
    }
    for (const commit of gaps) lines.push(`  diffowl review --commit ${commit}${depthOption}`);
  }
  return lines.join("\n");
}
