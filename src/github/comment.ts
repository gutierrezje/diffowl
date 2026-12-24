import type { BranchEvidence, BranchFinding, ReadinessResult } from "../review/readiness.js";

/** Opens every published comment. Publishing edits only a comment that starts with it. */
export const COMMENT_MARKER = "<!-- diffowl:branch-review -->";
const ATTRIBUTION =
  "<sub>Checked locally with [DiffOwl](https://github.com/gutierrezje/diffowl)</sub>";
// GitHub rejects a comment longer than 65,536 characters. The rest is room for the summary.
const FINDING_LIST_LIMIT = 60_000;

const DISPOSITION_ORDER = [
  "open",
  "regressed",
  "deferred",
  "pre-existing",
  "fixed",
  "dismissed",
] as const satisfies readonly BranchFinding["disposition"][];

export interface CommentInput {
  headCommit: string;
  readiness: Pick<ReadinessResult, "result" | "reason" | "blockers">;
  branch: BranchEvidence;
  includeFindings: boolean;
  attribution: boolean;
}

/**
 * Without `includeFindings` the comment holds only counts, the commit, and the readiness reason.
 * The readiness diagnostic stays out of it, because it can name files and commands.
 */
export function renderComment(input: CommentInput): string {
  const sections = [`${COMMENT_MARKER}\n${renderSummary(input)}`];
  if (input.includeFindings && input.branch.findings.length > 0) {
    sections.push(renderFindings(input.branch.findings));
  }
  if (input.attribution) sections.push(ATTRIBUTION);
  return sections.join("\n\n");
}

function renderSummary({ headCommit, readiness, branch }: CommentInput): string {
  const commit = `\`${headCommit.slice(0, 7)}\``;
  const verdict =
    readiness.result === "ready"
      ? `ready at ${commit}`
      : `not ready at ${commit} (${readiness.reason.replaceAll("-", " ")})`;
  const { covered, total } = branch.commits;
  return [
    `**DiffOwl:** ${verdict}`,
    `${covered} of ${total} ${total === 1 ? "commit" : "commits"} covered`,
    ...summarizeFindings(branch.findings, readiness.blockers.untracked),
  ].join(" · ");
}

function summarizeFindings(findings: BranchFinding[], untracked: number): string[] {
  if (findings.length === 0 && untracked === 0) return ["no findings recorded"];
  const count = (...dispositions: BranchFinding["disposition"][]) =>
    findings.filter((finding) => dispositions.includes(finding.disposition)).length;
  const fixed = count("fixed");
  const deferred = count("deferred");
  const preExisting = count("pre-existing");
  return [
    `${fixed} ${fixed === 1 ? "finding" : "findings"} fixed`,
    `${count("dismissed")} dismissed`,
    `${count("open", "regressed")} open`,
    ...(deferred > 0 ? [`${deferred} deferred`] : []),
    ...(preExisting > 0 ? [`${preExisting} pre-existing`] : []),
    ...(untracked > 0 ? [`${untracked} untracked`] : []),
  ];
}

function renderFindings(findings: BranchFinding[]): string {
  const lines = DISPOSITION_ORDER.flatMap((disposition) =>
    findings.filter((finding) => finding.disposition === disposition),
  ).map(
    (finding) =>
      `- ${finding.disposition} ${finding.severity}: ${codeSpan(finding.title)} in ${codeSpan(`${finding.file}:${finding.line}`)}`,
  );
  const shown: string[] = [];
  let length = 0;
  for (const line of lines) {
    length += line.length + 1;
    if (length > FINDING_LIST_LIMIT) break;
    shown.push(line);
  }
  const omitted = lines.length - shown.length;
  if (omitted > 0) shown.push(`- ${omitted} more not shown`);
  return shown.join("\n");
}

/**
 * Renders text a model wrote as inert text. GitHub does not process mentions, issue references,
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
