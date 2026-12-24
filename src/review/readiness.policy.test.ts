import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getReadiness } from "./readiness.js";
import { acceptPolicyChange, type PolicyConfirmationIo } from "./policy-change.js";
import {
  base,
  git,
  recordBase,
  recordHead,
  reviewBranch,
  root,
  useReadinessRepository,
} from "./readiness.test-support.js";

describe("review readiness", () => {
  useReadinessRepository();

  describe("branch policy changes", () => {
    const person = (answer: boolean): PolicyConfirmationIo => ({
      interactive: true,
      confirm: async () => answer,
    });
    const acknowledge = () => acceptPolicyChange({ projectRoot: root, base: "main" }, person(true));
    async function commitPolicy(yaml: string, message = "change review policy") {
      await writeFile(join(root, ".diffowl.yml"), yaml);
      await git("add", ".diffowl.yml");
      await git("commit", "-m", message);
      await recordHead();
    }

    it("does not report ready when the branch loosened review policy relative to its base", async () => {
      await commitPolicy('exclude:\n  - "**/*"\n');
      await reviewBranch();
      const result = await getReadiness({ projectRoot: root, base: "main" });
      expect(result).toMatchObject({
        result: "not-ready",
        reason: "policy-changed-on-branch",
        exit_code: 1,
        next_action: "acknowledge-policy-change",
        policy_change: { acknowledged: false },
      });
      expect(Object.keys(result.policy_change!).sort()).toEqual([
        "acknowledged",
        "base_policy_sha256",
      ]);
      expect(result.policy_change?.base_policy_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(result.policy_change?.base_policy_sha256).not.toBe(result.policy_sha256);
      expect(result.diagnostic).toContain(result.policy_change!.base_policy_sha256);
      expect(result.diagnostic).toContain(result.policy_sha256);
      expect(result.diagnostic).toContain(`diffowl policy accept --base ${base}.`);
      const withDepth = await getReadiness({ projectRoot: root, base: "main", depth: "default" });
      expect(withDepth.policy_change).not.toBeNull();
      expect(withDepth.policy_change!.base_policy_sha256).toBe(
        result.policy_change!.base_policy_sha256,
      );
      expect(withDepth.diagnostic).toContain(
        `diffowl policy accept --base ${base} --depth default.`,
      );
      expect(await readdir(join(root, ".diffowl"))).not.toContain("policy-acknowledgements.json");
    });

    it("becomes ready only after a person accepts the exact base and branch policy", async () => {
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "policy-changed-on-branch",
      });
      expect(await acknowledge()).toMatchObject({ kind: "accepted" });
      const ready = await getReadiness({ projectRoot: root, base: "main" });
      expect(ready).toMatchObject({
        result: "ready",
        reason: "ready",
        diagnostic: null,
        policy_change: { acknowledged: true },
      });
    });

    it("refuses to acknowledge without a terminal and records nothing when declined", async () => {
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      expect(
        await acceptPolicyChange(
          { projectRoot: root, base: "main" },
          { ...person(true), interactive: false },
        ),
      ).toEqual({ kind: "not-interactive" });
      expect(
        await acceptPolicyChange({ projectRoot: root, base: "main" }, person(false)),
      ).toMatchObject({ kind: "declined" });
      expect(await readdir(join(root, ".diffowl"))).not.toContain("policy-acknowledgements.json");
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "policy-changed-on-branch",
      });
    });

    it("invalidates the acknowledgement when the policy is edited again", async () => {
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      await acknowledge();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
      await commitPolicy("min_confidence: low\nskip_doc_only: true\n", "loosen further");
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "policy-changed-on-branch",
        policy_change: { acknowledged: false },
      });
      await acknowledge();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
    });

    it("compares against the policy committed at the base, including a branch that removes it", async () => {
      await git("checkout", "main");
      await writeFile(
        join(root, ".diffowl.yml"),
        'exclude:\n  - "**/*.md"\nrules:\n  - Check money math.\n',
      );
      await git("add", ".diffowl.yml");
      await git("commit", "-m", "base policy");
      await git("checkout", "feature");
      await git("rebase", "main");
      await recordBase();
      await recordHead();
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
        policy_change: null,
      });
      await git("rm", ".diffowl.yml");
      await git("commit", "-m", "drop the policy");
      await recordHead();
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "policy-changed-on-branch",
      });
    });

    it("ignores config edits that do not alter the effective review policy", async () => {
      await commitPolicy("# tuned locally\ntimeout: 900\nmin_confidence: medium\n");
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
        policy_change: null,
      });
      expect(await acknowledge()).toEqual({ kind: "unchanged" });
    });

    it("treats an unparseable base policy as a distinct policy that a person can acknowledge", async () => {
      await git("checkout", "main");
      await writeFile(join(root, ".diffowl.yml"), "min_confidence: sometimes\n");
      await git("add", ".diffowl.yml");
      await git("commit", "-m", "broken base policy");
      await git("checkout", "feature");
      await git("rebase", "main");
      await recordBase();
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      const result = await getReadiness({ projectRoot: root, base: "main" });
      expect(result).toMatchObject({
        result: "not-ready",
        reason: "policy-changed-on-branch",
        policy_change: {
          base_policy_sha256: expect.stringMatching(/^invalid:[0-9a-f]{64}$/),
          acknowledged: false,
        },
      });
      expect(await acknowledge()).toMatchObject({ kind: "accepted" });
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
      });
    });

    it("compares against the config the invocation directory would use at the base, not the project root's", async () => {
      await git("checkout", "main");
      await mkdir(join(root, "pkg"));
      await writeFile(join(root, ".diffowl.yml"), "min_confidence: low\n");
      await writeFile(join(root, "pkg", ".diffowl.yml"), "min_confidence: high\n");
      await writeFile(join(root, "pkg", "keep.txt"), "x\n");
      await git("add", ".");
      await git("commit", "-m", "loose root, strict package");
      await git("checkout", "feature");
      await git("rebase", "main");
      await git("rm", "pkg/.diffowl.yml");
      await git("commit", "-m", "drop the strict package policy");
      // Running from pkg now resolves the project root to the repository root.
      const result = await getReadiness({
        projectRoot: root,
        cwd: join(root, "pkg"),
        base: "main",
      });
      expect(result).toMatchObject({ policy_change: { acknowledged: false } });
      expect(result.policy_change?.base_policy_sha256).not.toBe(result.policy_sha256);
    });

    it("matches directory names literally when reading the base config", async () => {
      await git("checkout", "main");
      await mkdir(join(root, "pkg1"));
      await writeFile(join(root, "pkg1", ".diffowl.yml"), "min_confidence: high\n");
      await git("add", ".");
      await git("commit", "-m", "sibling package policy");
      await git("checkout", "feature");
      await git("rebase", "main");
      await mkdir(join(root, "pkg[1]"));
      await writeFile(join(root, "pkg[1]", ".diffowl.yml"), "timeout: 300\n");
      await git("add", ".");
      await git("commit", "-m", "new package with unrelated glob-like name");
      expect(await getReadiness({ projectRoot: join(root, "pkg[1]"), base: "main" })).toMatchObject(
        { policy_change: null },
      );
    });

    it("shows a person only the changed fields, named as in .diffowl.yml", async () => {
      await commitPolicy("min_confidence: low\nskip_doc_only: true\n");
      let shown: unknown;
      await acceptPolicyChange(
        { projectRoot: root, base: "main" },
        {
          interactive: true,
          confirm: async (change) => {
            shown = change.differences;
            return false;
          },
        },
      );
      expect(shown).toEqual([
        { field: "min_confidence", base: "medium", branch: "low" },
        { field: "skip_doc_only", base: false, branch: true },
      ]);
    });

    it("flags a review focus added on the branch and shows it as a change from none", async () => {
      await commitPolicy("focus: [security]\n");
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "policy-changed-on-branch",
      });
      let shown: unknown;
      await acceptPolicyChange(
        { projectRoot: root, base: "main" },
        {
          interactive: true,
          confirm: async (change) => {
            shown = change.differences;
            return false;
          },
        },
      );
      expect(shown).toEqual([{ field: "focus", base: [], branch: ["security"] }]);
    });

    async function mainChangesPolicy(yaml: string) {
      await git("checkout", "main");
      await writeFile(join(root, ".diffowl.yml"), yaml);
      await git("add", ".diffowl.yml");
      await git("commit", "-m", "main changes review policy");
      await git("checkout", "feature");
      await recordBase();
    }

    it("does not flag an un-rebased branch when only main changed policy after the split", async () => {
      const splitPoint = base;
      await mainChangesPolicy("min_confidence: high\n");
      await reviewBranch();
      const result = await getReadiness({ projectRoot: root, base: "main" });
      expect(result.target).toMatchObject({ base_commit: base, merge_base_commit: splitPoint });
      expect(result).toMatchObject({ result: "ready", policy_change: null });
      expect(await acknowledge()).toEqual({ kind: "unchanged" });
    });

    it("flags a branch policy edit against the merge base, and accepting it there makes the branch ready", async () => {
      const splitPoint = base;
      await mainChangesPolicy("min_confidence: high\n");
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      const result = await getReadiness({ projectRoot: root, base: "main" });
      expect(result).toMatchObject({
        reason: "policy-changed-on-branch",
        policy_change: { acknowledged: false },
      });
      expect(result.diagnostic).toContain("merge base");
      expect(result.diagnostic).toContain(`diffowl policy accept --base ${base}.`);
      const accepted = await acknowledge();
      expect(accepted).toMatchObject({
        kind: "accepted",
        change: {
          merge_base_commit: splitPoint,
          differences: [{ field: "min_confidence", base: "medium", branch: "low" }],
        },
      });
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
        policy_change: { acknowledged: true },
      });
    });

    it("fails visibly on both paths when the base shares no history with the branch", async () => {
      await commitPolicy("min_confidence: low\n");
      await git("checkout", "--orphan", "unrelated");
      await git("commit", "-m", "unrelated root");
      await git("checkout", "feature");
      expect(await getReadiness({ projectRoot: root, base: "unrelated" })).toMatchObject({
        reason: "operational-error",
      });
      await expect(
        acceptPolicyChange({ projectRoot: root, base: "unrelated" }, person(true)),
      ).rejects.toThrow(/merge-base/);
      expect(await readdir(join(root, ".diffowl")).catch(() => [])).not.toContain(
        "policy-acknowledgements.json",
      );
    });

    it("keeps an acknowledgement when the base commit moves but both policies are unchanged", async () => {
      await commitPolicy("min_confidence: low\n");
      await reviewBranch();
      await acknowledge();
      await git("checkout", "main");
      await writeFile(join(root, "other.txt"), "unrelated\n");
      await git("add", "other.txt");
      await git("commit", "-m", "unrelated base movement");
      await git("checkout", "feature");
      await git("rebase", "main");
      await recordBase();
      await recordHead();
      await reviewBranch();
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        result: "ready",
        policy_change: { acknowledged: true },
      });
    });

    it("walks up from a subdirectory project root to the base's nearest config", async () => {
      await git("checkout", "main");
      await writeFile(join(root, ".diffowl.yml"), "rules:\n  - Check money math.\n");
      await mkdir(join(root, "sub"));
      await writeFile(join(root, "sub", "keep.txt"), "x\n");
      await git("add", ".");
      await git("commit", "-m", "strict root policy");
      await git("checkout", "feature");
      await git("rebase", "main");
      // A nested config that restates the defaults hides the strict root policy from this project root.
      await writeFile(join(root, "sub", ".diffowl.yml"), "timeout: 300\n");
      await git("add", ".");
      await git("commit", "-m", "nested policy");
      expect(await getReadiness({ projectRoot: join(root, "sub"), base: "main" })).toMatchObject({
        policy_change: { acknowledged: false },
      });
      // Deleting the root config while running from a subdirectory is still compared with the base's root config.
      await git("rm", "sub/.diffowl.yml", ".diffowl.yml");
      await git("commit", "-m", "drop all policy");
      expect(await getReadiness({ projectRoot: join(root, "sub"), base: "main" })).toMatchObject({
        policy_change: { acknowledged: false },
      });
    });

    it("treats a flag-selected depth that differs from the base's configured depth as a policy change", async () => {
      await reviewBranch();
      expect(
        await getReadiness({ projectRoot: root, base: "main", depth: "shallow" }),
      ).toMatchObject({
        policy_change: { acknowledged: false },
      });
    });

    it("keeps higher-priority reasons and still reports the policy change", async () => {
      await commitPolicy("min_confidence: low\n");
      expect(await getReadiness({ projectRoot: root, base: "main" })).toMatchObject({
        reason: "missing-review",
        policy_change: { acknowledged: false },
      });
    });
  });
});
