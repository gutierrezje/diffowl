import type {
  BranchEvidence,
  BranchFinding,
  ReadinessReason,
  ReadinessResult,
} from "../review/readiness.js";

/** Opens every published comment. Publishing edits only a comment that starts with it. */
export const COMMENT_MARKER = "<!-- diffowl:branch-review -->";
// They enclose the findings list, so that an automatic update can carry a posted list over.
const FINDINGS_START = "<!-- diffowl:findings -->";
const FINDINGS_END = "<!-- /diffowl:findings -->";
const ATTRIBUTION =
  "<sub>Checked locally with [DiffOwl](https://github.com/gutierrezje/diffowl)</sub>";
// GitHub rejects a comment longer than 65,536 characters. The rest is room for the summary.
const FINDING_LIST_LIMIT = 60_000;
const COMMIT_LIST_LIMIT = 5;

// Fixed findings appear only in the counts: what is left to act on or disagree with comes first.
const LISTED = {
  open: "Open",
  regressed: "Open again",
  deferred: "Deferred",
  "pre-existing": "Pre-existing",
  dismissed: "Dismissed",
} as const satisfies Partial<Record<BranchFinding["disposition"], string>>;
type ListedFinding = BranchFinding & { disposition: keyof typeof LISTED };

/** Why readiness is not `ready`, for the reasons that the review and the counts do not show. */
const REASON_NOTES = {
  "incomplete-coverage": "DiffOwl could not check everything on this branch.",
  "review-pending": "Another review is still running.",
  "review-failed": "A review of this branch did not finish.",
  "dirty-worktree": "The checkout also had uncommitted changes, which this does not cover.",
  "policy-changed-on-branch":
    "This branch changes DiffOwl's review settings, and nobody has accepted that yet.",
} as const satisfies Partial<Record<ReadinessReason, string>>;

/** `counts` adds nothing to the summary, and `posted` repeats the list of an earlier comment. */
export type FindingsSection =
  | { kind: "counts" }
  | { kind: "current" }
  | { kind: "posted"; list: string };

export interface CommentInput {
  headCommit: string;
  baseBranch: string;
  readiness: Pick<ReadinessResult, "result" | "reason" | "blockers">;
  branch: BranchEvidence;
  findings: FindingsSection;
  attribution: boolean;
}

/**
 * Says what DiffOwl did, not whether the pull request is good: readers take "not ready" as a
 * verdict on the code, when it often means that the base moved.
 *
 * Unless it lists findings, the comment gets no finding text, paths, or dismissal reasons. The
 * readiness diagnostic stays out of it, because it can name files and commands.
 */
export function renderComment(input: CommentInput): string {
  const sections = [`${COMMENT_MARKER}\n${renderSummary(input)}`];
  if (input.findings.kind === "posted") {
    sections.push(input.findings.list);
  } else if (input.findings.kind === "current") {
    const listed = listedFindings(input.branch.findings);
    if (listed.length > 0) sections.push(renderFindings(listed, input.headCommit));
  }
  if (input.attribution) sections.push(ATTRIBUTION);
  return sections.join("\n\n");
}

/** The findings list of a posted comment, exactly as posted, or `null` when it has none. */
export function postedFindings(body: string): string | null {
  const start = body.indexOf(FINDINGS_START);
  // A finding's title can quote the end marker, and nothing after the list can.
  const end = body.lastIndexOf(FINDINGS_END);
  return start === -1 || end < start ? null : body.slice(start, end + FINDINGS_END.length);
}

/** Whether a posted comment lists findings from before the list had markers. */
export function hasUnmarkedFindings(body: string): boolean {
  return postedFindings(body) === null && /^- \*\*/m.test(body);
}

/** The findings that a list describes, in the order they appear. */
export function listedFindings(findings: BranchFinding[]): ListedFinding[] {
  return Object.keys(LISTED).flatMap((disposition) =>
    findings.filter((finding): finding is ListedFinding => finding.disposition === disposition),
  );
}

function renderSummary({ headCommit, baseBranch, readiness, branch }: CommentInput): string {
  const commit = shortCommit(headCommit);
  const { review } = branch;
  const counts = countFindings(branch.findings, readiness.blockers.untracked);
  const { reason } = readiness;
  const note = isNotedReason(reason) ? REASON_NOTES[reason] : undefined;
  if (review === null) {
    return [
      `**DiffOwl** has no finished review of this whole branch at ${commit}.`,
      ...(counts === null ? [] : [`Reviews of its commits so far: ${counts}.`]),
      ...(note === undefined ? [] : [note]),
    ].join(" ");
  }
  const { unreviewedCommits: missing, reviewers } = review;
  const except =
    missing.length === 0
      ? ""
      : `, except ${missing.length} ${missing.length === 1 ? "commit" : "commits"}`;
  const notes = [
    ...(missing.length === 0 ? [] : [`No current review covers ${listCommits(missing)}.`]),
    ...(review.currentBase
      ? []
      : [`The review was not against the latest ${codeSpan(baseBranch)}.`]),
    ...(review.currentPolicy
      ? []
      : ["DiffOwl's settings or review rules have changed since the review."]),
    ...(note === undefined ? [] : [note]),
  ];
  // A result that is not ready must never read like one that is.
  const explained =
    readiness.result === "ready" || readiness.reason === "finding-blocked" || notes.length > 0;
  if (!explained) {
    notes.push(`The review is not current (${readiness.reason.replaceAll("-", " ")}).`);
  }
  if (reviewers.length > 0) {
    notes.push(
      `${reviewers.length === 1 ? "Reviewer" : "Reviewers"}: ${reviewers.map(codeSpan).join(", ")}.`,
    );
  }
  const outcome = review.readNothing
    ? `found no files to review on this branch at ${commit}${except}, because its settings exclude them${counts === null ? "" : `: ${counts}`}.`
    : `reviewed this branch at ${commit}${except}: ${counts ?? "no warnings or errors"}.`;
  return [`**DiffOwl** ${outcome}`, ...notes].join(" ");
}

function isNotedReason(reason: ReadinessReason): reason is keyof typeof REASON_NOTES {
  return reason in REASON_NOTES;
}

function countFindings(findings: BranchFinding[], untracked: number): string | null {
  const total = findings.length + untracked;
  if (total === 0) return null;
  const count = (...dispositions: BranchFinding["disposition"][]) =>
    findings.filter((finding) => dispositions.includes(finding.disposition)).length;
  const open = count("open", "regressed");
  const parts: [number, string][] = [
    [count("fixed"), "fixed"],
    [count("dismissed"), "dismissed"],
    [count("deferred"), "deferred"],
    [count("pre-existing"), "pre-existing"],
    [untracked, "untracked"],
  ];
  return [
    `${total} ${total === 1 ? "finding" : "findings"}`,
    ...parts.filter(([amount]) => amount > 0).map(([amount, label]) => `${amount} ${label}`),
    `${open === 0 ? "none" : open} open`,
  ].join(", ");
}

function listCommits(commits: string[]): string {
  const shown = commits.slice(0, COMMIT_LIST_LIMIT).map(shortCommit).join(", ");
  const omitted = commits.length - COMMIT_LIST_LIMIT;
  return omitted > 0 ? `${shown} and ${omitted} more` : shown;
}

function shortCommit(commit: string): string {
  return `\`${commit.slice(0, 7)}\``;
}

function renderFindings(findings: ListedFinding[], headCommit: string): string {
  const items = findings.map((finding) => {
    const { disposition, dispositionReason: reason } = finding;
    const line = `- **${LISTED[disposition]}** ${finding.severity}: ${codeSpan(finding.title)} in ${codeSpan(`${finding.file}:${finding.line}`)}`;
    return reason ? `${line}<br>Reason: ${codeSpan(reason)}` : line;
  });
  const shown: string[] = [];
  let length = 0;
  for (const item of items) {
    length += item.length + 1;
    if (length > FINDING_LIST_LIMIT) break;
    shown.push(item);
  }
  const omitted = items.length - shown.length;
  if (omitted > 0) shown.push(`- ${omitted} more not shown`);
  // An automatic update can leave this list behind the summary, so it names its own commit.
  return `${FINDINGS_START}\nFindings as of ${shortCommit(headCommit)}:\n\n${shown.join("\n")}\n\n${FINDINGS_END}`;
}

/**
 * Renders text from a model or a dismissal reason as inert text. GitHub does not process mentions, issue references,
 * links, or HTML in a code span. One line and a fence longer than any backtick run in the text
 * keep the text from closing the span. GitHub ignores a fence of more than 1,000 backticks, so
 * long runs are shortened.
 */
function codeSpan(text: string): string {
  const line = text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/`{10,}/g, "`".repeat(9))
    .trim();
  const longestRun = Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  return `${fence} ${line} ${fence}`;
}
