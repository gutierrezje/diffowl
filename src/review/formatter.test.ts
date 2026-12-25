import { describe, expect, it } from "vitest";
import { stripVTControlCharacters } from "node:util";
import {
  formatExcludedCandidateSummary,
  formatMarkdownCodeSpan,
  formatReview,
} from "./formatter.js";
import type { ReviewFinding, ReviewReport } from "./types.js";

const tracked: ReviewFinding = {
  severity: "error",
  file: "src/first.ts",
  line: 1,
  title: "Tracked issue",
  body: "Tracked body.",
  evidence: "\n  if (a)\n    first()\n",
  confidence: "high",
  durable: { id: "fnd_first", classification: "regressed", status: "regressed" },
};
const untracked: ReviewFinding = {
  severity: "warning",
  file: "src/second.ts",
  line: 2,
  title: "Untracked issue",
  body: "First line.\n\nSecond line.",
  confidence: "medium",
};

function format(report: Partial<ReviewReport>): string {
  return stripVTControlCharacters(formatReview({ summary: "Summary.", findings: [], ...report }));
}

describe("formatReview", () => {
  it("numbers findings in review order and names each stored finding's ID and state", () => {
    expect(format({ findings: [tracked, untracked] })).toBe(`Summary.

1. error src/first.ts:1 Tracked issue
   fnd_first (regressed), high confidence
   Evidence:
     if (a)
       first()
   Tracked body.
2. warning src/second.ts:2 Untracked issue
   medium confidence
   First line.

   Second line.

Found 1 error, 1 warning`);
  });

  it("shows control characters from the reviewer instead of sending them to the terminal", () => {
    const hostile = "\u001b[2J\u009bhidden\rover\u0007";
    const output = formatReview({
      summary: hostile,
      findings: [
        {
          ...untracked,
          file: hostile,
          title: hostile,
          body: `a\r\n\tb${hostile}`,
          evidence: hostile,
        },
      ],
      diagnostics: [hostile],
    });
    // Only DiffOwl's own colors may remain.
    expect(stripVTControlCharacters(output)).not.toMatch(/[^\P{Cc}\n\t]/u);
    expect(output.match(/\\x1b\[2J\\x9bhidden\\x0dover\\x07/g)).toHaveLength(6);
    expect(output).toContain("   a\n   \tb");
  });

  it("prints notes outside the changed files in full, because nothing stores them", () => {
    const output = format({
      outsideChangedFiles: [
        { ...untracked, file: "docs/guide.md", line: 42, evidence: "old text", body: "Stale." },
      ],
    });
    expect(output).toContain("Outside Changed Files");
    expect(output).toContain(
      "- warning docs/guide.md:42 Untracked issue\n   medium confidence\n   Evidence:\n   old text\n   Stale.",
    );
    expect(output).toContain("No actionable findings were reported for this review.");
  });

  it("keeps a path or title with line breaks from passing for another finding", () => {
    const output = format({
      findings: [
        { ...untracked, file: "a  b.ts\n2. error b.ts", title: "Real\n3. error c.ts:1 Fake" },
      ],
    });
    expect(output.match(/^\d+\. .*$/gm)).toEqual([
      "1. warning a  b.ts\\x0a2. error b.ts:2 Real\\x0a3. error c.ts:1 Fake",
    ]);
  });

  it("lists suppressed findings with their status and without a number", () => {
    const durable = {
      id: "fnd_old",
      classification: "existing",
      status: "dismissed",
      lifecycleSuppressed: true,
    } as const;
    const output = format({ suppressedFindings: [{ ...tracked, durable }] });
    expect(output).toContain(
      "Suppressed findings\n- error src/first.ts:1 Tracked issue\n   fnd_old (dismissed), high confidence",
    );
  });

  it("lists diagnostics and omits sections with nothing in them", () => {
    expect(format({ diagnostics: ["Raw binary contents were not reviewed."] })).toContain(
      "Diagnostics\n- Raw binary contents were not reviewed.",
    );
    expect(format({ outsideChangedFiles: [], suppressedFindings: [], diagnostics: [] })).toBe(
      "Summary.\n\nNo actionable findings were reported for this review.",
    );
  });

  it("prints the review scope and actionable count without calling incomplete input clean", () => {
    const output = stripVTControlCharacters(
      formatReview(
        {
          summary: "Summary.",
          findings: [],
          diagnostics: [
            "Review input is incomplete: render-diff-truncated=1. Findings cover only the available input.",
          ],
        },
        { target: { kind: "base", ref: "main" } },
      ),
    );

    expect(output).toContain("Review scope: branch changes relative to main");
    expect(output).toContain("Actionable findings: 0.");
    expect(output).toContain("render-diff-truncated=1");
    expect(output).not.toContain("Clean commit!");
  });

  it("names deferred findings without including their bodies", () => {
    const output = stripVTControlCharacters(
      formatReview(
        {
          summary: "Summary.",
          findings: [],
          diagnostics: [
            "Hidden findings: 1 deferred, 0 dismissed. Check diffowl readiness --format json for deferred IDs on this branch.",
          ],
        },
        { target: { kind: "staged" } },
      ),
    );

    expect(output).toContain("Review scope: staged changes");
    expect(output).toContain("Actionable findings: 0.");
    expect(output).toContain(
      "Hidden findings: 1 deferred, 0 dismissed. Check diffowl readiness --format json for deferred IDs on this branch.",
    );
  });
});

describe("formatMarkdownCodeSpan", () => {
  it("uses a delimiter longer than any backtick run in the text", () => {
    expect(formatMarkdownCodeSpan("a `b` c")).toBe("``a `b` c``");
    expect(formatMarkdownCodeSpan("`inline`")).toBe("`` `inline` ``");
  });
});

describe("formatExcludedCandidateSummary", () => {
  it("summarizes excluded candidates and points users to a fresh review", () => {
    expect(formatExcludedCandidateSummary(1, 0)).toBe(
      "1 candidate excluded from findings: 1 below the confidence threshold. Run a new review if you need more model analysis.",
    );
  });

  it("says outside-file candidates are listed rather than lost", () => {
    expect(formatExcludedCandidateSummary(1, 2)).toBe(
      "3 candidates excluded from findings: 1 below the confidence threshold and 2 outside changed files (listed under Outside Changed Files). Run a new review if you need more model analysis.",
    );
    expect(formatExcludedCandidateSummary(0, 1)).toBe(
      "1 candidate excluded from findings: 1 outside changed files (listed under Outside Changed Files).",
    );
  });
});
