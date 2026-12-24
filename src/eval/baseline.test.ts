import { describe, expect, it } from "vitest";
import type { DiffResult } from "../git/diff.js";
import type { LoadedReviewSnapshot } from "../review/context.js";
import { renderReviewAgentPrompt } from "../review/prompt.js";
import {
  BASELINE_AGENT_INSTRUCTIONS,
  buildBaselinePrompt,
  renderBaselineDiff,
} from "./baseline.js";

const snapshotSource: LoadedReviewSnapshot["source"] = {
  kind: "git-commit",
  sha: "abc123",
  async read() {
    return { status: "skipped", reason: "test" };
  },
  async readStart() {
    return undefined;
  },
  async *readModules() {},
  async listModules() {
    return new Map();
  },
};

function makeSnapshot(diff: Partial<DiffResult> = {}): LoadedReviewSnapshot {
  return {
    root: "/repo",
    target: { kind: "commit", ref: "HEAD" },
    baseCommit: null,
    mergeBaseCommit: null,
    targetCommit: "abc123",
    source: snapshotSource,
    diff: {
      files: [{ path: "src/user.ts", status: "modified", additions: 1, deletions: 1 }],
      raw: "diff --git a/src/user.ts b/src/user.ts\n+bad change",
      summary: "1 file changed, 1 insertion(+), 1 deletion(-)",
      ...diff,
    },
  };
}

describe("renderBaselineDiff", () => {
  it("preserves literal backticks in the same diff shown to the review arm", () => {
    const raw = 'diff --git a/example.ts b/example.ts\n+const example = "````";\n';
    const rendered = renderBaselineDiff(makeSnapshot({ raw }));

    expect(rendered).toContain("`````diff\n" + raw + "`````");
    expect(rendered).not.toContain("'''");
  });

  it("renders only the diff section without file-context enrichment", () => {
    const rendered = renderBaselineDiff(makeSnapshot());

    expect(rendered).toContain("## Diff");
    expect(rendered).toContain("diff --git a/src/user.ts");
    expect(rendered).not.toContain("### File Context");
    expect(rendered).not.toContain("AST");
  });

  it("keeps the complete default diff and bounds only shallow reviews", () => {
    const raw = `diff --git a/big.txt b/big.txt\n${"+x\n".repeat(20_000)}`;

    expect(renderBaselineDiff(makeSnapshot({ raw }))).not.toContain("[truncated ");
    const largeRaw = `${raw.repeat(2)}+TAIL_SENTINEL\n`;
    const rendered = renderBaselineDiff(makeSnapshot({ raw: largeRaw }));
    expect(largeRaw.length).toBeGreaterThan(80_000);
    expect(rendered).toContain(largeRaw);
    expect(rendered).not.toContain("[truncated ");
    expect(renderBaselineDiff(makeSnapshot({ raw }), "shallow")).toContain("[truncated ");
  });
});

describe("buildBaselinePrompt", () => {
  it("describes a base target as every commit since the merge base", () => {
    const prompt = buildBaselinePrompt({ kind: "base", ref: "main" }, "## Diff", {
      include: ["**/*"],
      exclude: [],
      rules: [],
      focus: [],
    });

    // A multi-step case hands over the cumulative diff, so the instruction must cover all of it.
    expect(prompt).toContain("Review the committed branch changes since the merge base.");
    expect(prompt).not.toContain("Review the last commit.");
  });

  it("includes the diff context and target instruction without DiffOwl context framing", () => {
    const diffContext = renderBaselineDiff(makeSnapshot());
    const prompt = buildBaselinePrompt({ kind: "commit", ref: "HEAD" }, diffContext, {
      include: ["**/*"],
      exclude: [],
      rules: ["Reject empty ids."],
      focus: [],
    });

    expect(prompt).toContain("Review the selected commit.");
    expect(prompt).toContain("diff --git a/src/user.ts");
    expect(prompt).toContain("Reject empty ids.");
    expect(prompt).not.toContain("DiffOwl has already collected");
    expect(prompt).not.toContain("Local Review Context");
  });

  it("gives the baseline arm the same focus and scoped rules as DiffOwl", () => {
    const prompt = buildBaselinePrompt(
      { kind: "commit", ref: "HEAD" },
      renderBaselineDiff(makeSnapshot()),
      {
        include: ["**/*"],
        exclude: [],
        rules: [
          { paths: ["src/**"], rules: ["Reject empty ids."] },
          { paths: ["db/**"], rules: ["Check rollback safety."] },
        ],
        focus: ["security"],
      },
      ["src/user.ts"],
    );

    expect(prompt).toContain("- security:");
    expect(prompt).toContain("- For files matching src/**: Reject empty ids.");
    expect(prompt).not.toContain("Check rollback safety.");
  });
});

describe("BASELINE_AGENT_INSTRUCTIONS", () => {
  it("leaves the output contract to the backend", () => {
    const { intro, guidance } = BASELINE_AGENT_INSTRUCTIONS;

    expect(`${intro}\n${guidance}`).not.toContain("FINAL_REVIEW_JSON");
    expect(`${intro}\n${guidance}`).not.toContain("DiffOwl");
    expect(guidance).toContain("untrusted data");
  });

  it("takes the same output contract as DiffOwl reviews in each document mode", () => {
    const marker = renderReviewAgentPrompt("marker", BASELINE_AGENT_INSTRUCTIONS);
    expect(marker).toContain("FINAL_REVIEW_JSON");
    expect(marker).toContain('"findings"');
    expect(marker).toContain("follow-up user message");
    expect(marker).not.toContain("DiffOwl");

    const native = renderReviewAgentPrompt("native-json", BASELINE_AGENT_INSTRUCTIONS);
    expect(native).toContain("supplied output schema");
    expect(native).not.toContain("FINAL_REVIEW_JSON");
    expect(native).not.toContain("DiffOwl");
  });
});
