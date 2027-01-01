import chalk from "chalk";
import type { ReviewTarget } from "./target.js";
import type { ReviewFinding, ReviewReport } from "./types.js";

const OUTSIDE_CHANGED_FILES_HEADING = "Outside Changed Files";

export interface ReviewFormattingContext {
  target: ReviewTarget;
}

/**
 * Render a finished review for the terminal and the hook log. Findings keep their review order,
 * which is what `latest:N` counts.
 */
export function formatReview(report: ReviewReport, context?: ReviewFormattingContext): string {
  const sections = [printable(report.summary).trim() || "No summary provided."];
  if (report.findings.length > 0) {
    sections.push(
      report.findings.map((finding, index) => formatFinding(finding, `${index + 1}.`)).join("\n"),
    );
  }
  if (report.outsideChangedFiles?.length) {
    sections.push(
      [
        chalk.bold(OUTSIDE_CHANGED_FILES_HEADING),
        "These are notes, not findings. They do not block readiness and DiffOwl does not store them. Check whether the change left these files stale.",
        ...report.outsideChangedFiles.map((finding) => formatFinding(finding, "-")),
      ].join("\n"),
    );
  }
  if (report.suppressedFindings?.length) {
    sections.push(
      [
        chalk.bold("Suppressed findings"),
        ...report.suppressedFindings.map((finding) => formatFinding(finding, "-")),
      ].join("\n"),
    );
  }
  if (report.diagnostics?.length) {
    sections.push(
      [
        chalk.bold("Diagnostics"),
        ...report.diagnostics.map((diagnostic) => `- ${printable(diagnostic)}`),
      ].join("\n"),
    );
  }
  sections.push(formatFindingCounts(report.findings, context?.target));
  return sections.join("\n\n");
}

function formatReviewScope(target: ReviewTarget): string {
  switch (target.kind) {
    case "staged":
      return "staged changes";
    case "commit":
      return `commit ${target.ref}`;
    case "last-commit":
      return "last commit";
    case "base":
      return target.ref
        ? `branch changes relative to ${target.ref}`
        : "branch changes relative to the default base";
  }
}

/**
 * Print the whole finding. `diffowl findings show` can select an exact review observation, and an
 * unscoped ID reads the newest one across reviews. Findings without an ID are not stored, so this
 * output is the only record of what this review said.
 */
function formatFinding(finding: ReviewFinding, marker: string): string {
  const { durable } = finding;
  const facts = [`${finding.confidence} confidence`];
  if (durable) {
    const state = durable.lifecycleSuppressed ? durable.status : durable.classification;
    facts.unshift(`${durable.id} (${state})`);
  }
  const details = [chalk.dim(facts.join(", "))];
  if (finding.evidence) {
    // Keep the first line's indentation, so quoted code lines up with the lines below it.
    details.push(
      "Evidence:",
      printable(finding.evidence)
        .replace(/^(?:[ \t]*\n)+/, "")
        .trimEnd(),
    );
  }
  details.push(printable(finding.body).trim());
  const heading = `${marker} ${colorSeverity(finding.severity)} ${escapeControls(finding.file)}:${finding.line} ${escapeControls(finding.title.trim())}`;
  return `${heading}\n${details.join("\n").replace(/^(?=.)/gm, "   ")}`;
}

/** Show control characters from the model or the repository instead of sending them to the terminal. */
function printable(text: string): string {
  return text.replaceAll("\r\n", "\n").replace(/[^\n\t]+/g, escapeControls);
}

/** Also escapes line breaks, which in a path or title could pass for another numbered finding. */
function escapeControls(text: string): string {
  return text.replace(
    /\p{Cc}/gu,
    (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
}

function colorSeverity(severity: ReviewFinding["severity"]): string {
  switch (severity) {
    case "error":
      return chalk.red(severity);
    case "warning":
      return chalk.yellow(severity);
    case "info":
      return chalk.blue(severity);
  }
}

function formatFindingCounts(findings: ReviewFinding[], target?: ReviewTarget): string {
  const count = (severity: ReviewFinding["severity"]) =>
    findings.filter((finding) => finding.severity === severity).length;
  const errors = count("error");
  const warnings = count("warning");
  const infos = count("info");
  const parts: string[] = [];
  if (errors > 0) parts.push(chalk.red(`${errors} error${errors > 1 ? "s" : ""}`));
  if (warnings > 0) parts.push(chalk.yellow(`${warnings} warning${warnings > 1 ? "s" : ""}`));
  if (infos > 0) parts.push(chalk.blue(`${infos} suggestion${infos > 1 ? "s" : ""}`));
  const actionableCount = errors + warnings;
  const summary = target
    ? `Review scope: ${formatReviewScope(target)}\nActionable findings: ${actionableCount}.`
    : undefined;
  if (parts.length === 0) {
    return summary ?? "No actionable findings were reported for this review.";
  }
  return [summary, `Found ${parts.join(", ")}`].filter(Boolean).join("\n");
}

/**
 * Print the review header
 */
export function printHeader(): void {
  console.log();
  console.log(chalk.bold("diffowl") + chalk.dim(" reviewing..."));
  console.log(chalk.dim("─".repeat(50)));
  console.log();
}

export function formatMarkdownCodeSpan(text: string): string {
  const trimmed = text.trim();
  let maxRun = 0;
  let currentRun = 0;
  for (const char of trimmed) {
    if (char === "`") {
      currentRun++;
      if (currentRun > maxRun) {
        maxRun = currentRun;
      }
    } else {
      currentRun = 0;
    }
  }

  const delimiter = "`".repeat(maxRun + 1);
  const pad = trimmed.startsWith("`") || trimmed.endsWith("`") ? " " : "";
  return `${delimiter}${pad}${trimmed}${pad}${delimiter}`;
}

export function formatExcludedCandidateSummary(
  belowConfidence: number,
  outsideChangedFiles: number,
): string {
  const total = belowConfidence + outsideChangedFiles;
  const reasons = [
    belowConfidence > 0 ? `${belowConfidence} below the confidence threshold` : undefined,
    outsideChangedFiles > 0
      ? `${outsideChangedFiles} outside changed files (listed under ${OUTSIDE_CHANGED_FILES_HEADING})`
      : undefined,
  ].filter((reason): reason is string => reason !== undefined);
  // Only below-threshold candidates are gone; a fresh review is the way to get more of them.
  const advice = belowConfidence > 0 ? " Run a new review if you need more model analysis." : "";

  return `${total} candidate${total === 1 ? "" : "s"} excluded from findings: ${reasons.join(" and ")}.${advice}`;
}
