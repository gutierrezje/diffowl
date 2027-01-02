import { existsSync } from "node:fs";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as preExisting from "../state/pre-existing.js";
import { PreExistingComparisonSchema } from "../state/pre-existing.js";
import { getReadiness, verifyPreExistingFinding } from "./readiness.js";
import type { ReviewFinding } from "./types.js";
import { openStateDatabase, closeStateDatabase } from "../state/db.js";
import { listObservationsForReview } from "../state/repositories/observations.js";
import { deferFinding, fixFinding, reopenFinding } from "../state/lifecycle.js";
import {
  base,
  git,
  head,
  recordHead,
  reviewBranch,
  root,
  useReadinessRepository,
} from "./readiness.test-support.js";

describe("review readiness", () => {
  useReadinessRepository();

  describe("verified pre-existing findings", () => {
    const warning: ReviewFinding = {
      file: "price.ts",
      line: 1,
      severity: "warning",
      confidence: "high",
      title: "Currency missing",
      body: "Price needs a currency",
      evidence: "currency missing",
    };

    async function comparison() {
      const reviewId = await reviewBranch([warning]);
      const { blocking_findings } = await getReadiness({ projectRoot: root, base: "main" });
      return {
        finding_id: blocking_findings[0]!.id,
        review_id: reviewId,
        issue: "https://example.org/issues/1",
        verified_by: "check-currency",
        expected: "currency set",
        baseline: { commit: base, observed: "missing" },
        head: { commit: head, observed: "missing" },
      };
    }

    it("requires a tracked, matching failure on the exact clean revisions and review", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      const verify = (changes: Partial<typeof evidence>) =>
        verifyPreExistingFinding(
          options,
          evidence.finding_id,
          { ...evidence, ...changes },
          "agent",
        );
      for (const change of [
        { issue: "issue-1" },
        { verified_by: " " },
        { head: { commit: head, observed: " " } },
      ]) {
        expect(PreExistingComparisonSchema.safeParse({ ...evidence, ...change }).success).toBe(
          false,
        );
      }
      await expect(verify({ finding_id: "another" })).rejects.toThrow(/finding ID/);
      await expect(verify({ review_id: "older" })).rejects.toThrow(/review ID/);
      await expect(verify({ baseline: evidence.head })).rejects.toThrow(/merge base/);
      await expect(verify({ head: evidence.baseline })).rejects.toThrow(/HEAD/);
      await expect(verify({ expected: "missing" })).rejects.toThrow(/same failure/);
      await expect(verify({ head: { commit: head, observed: "changed" } })).rejects.toThrow(
        /same failure/,
      );
      expect(await getReadiness(options)).toMatchObject({ reason: "finding-blocked" });
      await writeFile(join(root, "extra"), "dirty");
      await expect(verify({})).rejects.toThrow(/local changes/);
      expect(existsSync(join(root, ".diffowl", "pre-existing"))).toBe(false);
    }, 30000);

    it("keeps a deferral visible and expires the verification after a lifecycle round trip", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      const id = evidence.finding_id;
      const decision = { actor: "agent" as const, reason: "Tracked separately" };
      const state = await openStateDatabase(join(root, ".diffowl"));
      deferFinding(state.db, id, decision);
      closeStateDatabase(state);
      expect(await getReadiness(options)).toMatchObject({ blockers: { deferred: 1 } });
      await verifyPreExistingFinding(options, id, evidence, "agent");
      expect(await getReadiness(options)).toMatchObject({
        result: "ready",
        blockers: { deferred: 0 },
        pre_existing_findings: [{ id, status: "deferred", review_id: evidence.review_id }],
      });
      const reopened = await openStateDatabase(join(root, ".diffowl"));
      reopenFinding(reopened.db, id, decision);
      deferFinding(reopened.db, id, decision);
      closeStateDatabase(reopened);
      expect(await getReadiness(options)).toMatchObject({
        reason: "finding-blocked",
        blockers: { deferred: 1 },
      });
    });

    it("does not carry evidence to another base, policy or observation", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "agent");
      expect(await getReadiness({ ...options, depth: "shallow" })).toMatchObject({
        reason: "finding-blocked",
      });
      await git("checkout", "-b", "advanced", "main");
      await git("commit", "--allow-empty", "-m", "advance base");
      await git("checkout", "feature");
      expect(await getReadiness({ ...options, base: "advanced" })).toMatchObject({
        reason: "finding-blocked",
      });
      expect(await getReadiness(options)).toMatchObject({ result: "ready" });
      const latest = await reviewBranch([warning]);
      expect(await getReadiness(options)).toMatchObject({
        blocking_findings: [{ id: evidence.finding_id, review_id: latest }],
      });
      evidence.review_id = latest;
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "agent");
      expect(await getReadiness(options)).toMatchObject({ result: "ready" });
    }, 30000);

    it("does not carry evidence to another head or grant missing review coverage", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "agent");
      await writeFile(join(root, "repair.ts"), "export const repair = 1;\n");
      await git("add", "repair.ts");
      await git("commit", "-m", "repair");
      expect(await getReadiness(options)).toMatchObject({ reason: "finding-blocked" });
      evidence.head.commit = await git("rev-parse", "HEAD");
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "agent");
      expect(await getReadiness(options)).toMatchObject({
        reason: "stale-coverage",
        blockers: { open: 0 },
      });
    }, 30000);

    it("ignores a later observation of the same finding on a different branch", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "agent");
      await git("checkout", "-b", "other", "main");
      await writeFile(join(root, "price.ts"), "export const price = 14;\n");
      await git("commit", "-am", "unrelated price change");
      await recordHead();
      const other = await reviewBranch([warning]);
      expect(await getReadiness(options)).toMatchObject({
        blocking_findings: [{ id: evidence.finding_id, review_id: other }],
      });
      await git("checkout", "feature");
      expect(await getReadiness(options)).toMatchObject({
        result: "ready",
        pre_existing_findings: [{ id: evidence.finding_id, review_id: evidence.review_id }],
      });
    }, 30000);

    it("rejects a mixed snapshot when a finding reopens during the receipt read", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "agent");
      const receipt = join(root, ".diffowl", "pre-existing");
      const path = join(receipt, (await readdir(receipt))[0]!);
      const pending = await readFile(path);
      await rm(path);
      const another = await reviewBranch([
        { ...warning, title: "Wrong tax", evidence: "wrong tax" },
      ]);
      const state = await openStateDatabase(join(root, ".diffowl"));
      const otherId = listObservationsForReview(state.db, another)[0]!.findingId;
      fixFinding(state.db, otherId, {
        actor: "user",
        note: "Checked tax",
        verifiedBy: ["check-tax"],
        commitRef: head,
      });
      closeStateDatabase(state);
      const read = preExisting.readPreExistingFinding;
      const intercept = vi
        .spyOn(preExisting, "readPreExistingFinding")
        .mockImplementationOnce(async (dir, scope) => {
          // A blocks until B has reopened. There is no instant when both are clear.
          const writer = await openStateDatabase(dir);
          reopenFinding(writer.db, otherId, { actor: "user", reason: "Still reproducible" });
          closeStateDatabase(writer);
          await writeFile(path, pending);
          return read(dir, scope);
        });
      try {
        const invalid = await getReadiness(options);
        expect(invalid).toMatchObject({
          reason: "operational-error",
          diagnostic: expect.stringContaining("Review state changed"),
          blocking_findings: [],
        });
        expect(invalid.pre_existing_findings).toBeUndefined();
      } finally {
        intercept.mockRestore();
      }
      expect(await getReadiness(options)).toMatchObject({
        reason: "finding-blocked",
        blocking_findings: [{ id: otherId }],
      });
    }, 30000);

    it("rejects malformed direct calls before they can replace a valid receipt", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      const verified = await verifyPreExistingFinding(
        options,
        evidence.finding_id,
        evidence,
        "agent",
      );
      await expect(
        verifyPreExistingFinding(
          options,
          evidence.finding_id,
          { ...evidence, verified_by: "  " },
          "agent",
        ),
      ).rejects.toThrow();
      expect(await getReadiness(options)).toMatchObject({
        result: "ready",
        pre_existing_findings: [verified],
      });
    }, 30000);

    it("does not report success when a lifecycle change races the receipt write", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      const id = evidence.finding_id;
      const record = preExisting.recordPreExistingFinding;
      const intercept = vi
        .spyOn(preExisting, "recordPreExistingFinding")
        .mockImplementationOnce(async (dir, scope, data, actor) => {
          const writer = await openStateDatabase(dir);
          deferFinding(writer.db, id, { actor: "user", reason: "Needs review" });
          closeStateDatabase(writer);
          return record(dir, scope, data, actor);
        });
      try {
        await expect(verifyPreExistingFinding(options, id, evidence, "agent")).rejects.toThrow(
          /changed during verification/,
        );
      } finally {
        intercept.mockRestore();
      }
      expect(await getReadiness(options)).toMatchObject({
        reason: "finding-blocked",
        blocking_findings: [{ id, status: "deferred" }],
      });
    }, 30000);

    it("fails closed on a damaged receipt without rewriting it", async () => {
      const evidence = await comparison();
      const options = { projectRoot: root, base: "main" };
      await verifyPreExistingFinding(options, evidence.finding_id, evidence, "user");
      const directory = join(root, ".diffowl", "pre-existing");
      const path = join(directory, (await readdir(directory))[0]!);
      await writeFile(path, "{}");
      expect(await getReadiness(options)).toMatchObject({
        reason: "operational-error",
        exit_code: 2,
      });
      expect(await readFile(path, "utf8")).toBe("{}");
    });
  });
});
