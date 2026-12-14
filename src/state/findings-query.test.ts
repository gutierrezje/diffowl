import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InvalidFindingTransitionError } from "./db.js";
import { archiveStaleFindings } from "./finding-archive.js";
import {
  deferFindingByLocator,
  dismissFindingByLocator,
  fixFindingByLocator,
  listArchivedFindingItems,
  listUnresolvedFindings,
  LocatorAmbiguousError,
  LocatorNotFoundError,
  reopenFindingByLocator,
  requireFindingDetail,
  withFindingDatabase,
} from "./findings-query.js";
import { reconcileReviewFindings } from "./reconcile.js";
import { listReportedFindingIds } from "./repositories/observations.js";
import type { ReviewFinding } from "../review/types.js";
import {
  insertTestReview as insertReview,
  persistTestReview,
  removeTempStateDir,
} from "./test-helpers.js";
import type { FindingCandidate } from "./types.js";

let tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.map((dir) => removeTempStateDir(dir)));
  tempDirs = [];
});

const candidate: FindingCandidate = {
  file: "src/auth.ts",
  line: 12,
  severity: "warning",
  confidence: "high",
  title: "Missing null check",
  body: "The handler does not validate the payload.",
  evidence: "if (!payload) return;",
};

const otherCandidate: FindingCandidate = {
  ...candidate,
  file: "src/other.ts",
  title: "Other",
  body: "Other body.",
  evidence: "x();",
};

/** The checkout HEAD that baseReview() targets. */
const HEAD = { head: "abc123" };

describe("findings query", () => {
  it("lists unresolved findings with latest observation metadata", async () => {
    const dir = await createTempDir();
    await withFindingDatabase(dir, (db) => {
      const review = insertReview(db, baseReview());
      reconcileReviewFindings(db, review.id, [candidate]);
      const items = listUnresolvedFindings(db);
      expect(items).toHaveLength(1);
      expect(items[0]?.finding.status).toBe("open");
      expect(items[0]?.observation?.title).toBe(candidate.title);
      expect(items[0]?.occurrence_count).toBe(1);
    });
  });

  it("resolves full ids, prefixes, and latest ordinals", async () => {
    const dir = await createTempDir();
    await withFindingDatabase(dir, (db) => {
      const review = insertReview(db, baseReview());
      const reconciled = reconcileReviewFindings(db, review.id, [candidate]);
      const findingId = reconciled.observations[0]?.finding.id;
      if (!findingId) {
        throw new Error("Expected finding id.");
      }

      expect(requireFindingDetail(db, findingId, HEAD).finding.id).toBe(findingId);
      expect(requireFindingDetail(db, findingId.slice(0, 12), HEAD).finding.id).toBe(findingId);
      expect(requireFindingDetail(db, "latest:1", HEAD).finding.id).toBe(findingId);
    });
  });

  it("applies lifecycle mutations by locator", async () => {
    const dir = await createTempDir();
    await withFindingDatabase(dir, (db) => {
      const review = insertReview(db, baseReview());
      reconcileReviewFindings(db, review.id, [candidate]);

      const dismissed = dismissFindingByLocator(
        db,
        "latest:1",
        {
          actor: "user",
          reason: "False positive.",
        },
        HEAD,
      );
      expect(dismissed.finding.status).toBe("dismissed");
      expect(listUnresolvedFindings(db)).toHaveLength(0);

      expect(() =>
        dismissFindingByLocator(
          db,
          "latest:1",
          {
            actor: "user",
            reason: "Again.",
          },
          HEAD,
        ),
      ).toThrow(InvalidFindingTransitionError);

      const fixedCandidate: FindingCandidate = {
        ...candidate,
        file: "src/other.ts",
        title: "Other issue",
        body: "Another body.",
        evidence: "doThing();",
      };
      const fixedReconcile = reconcileReviewFindings(db, review.id, [fixedCandidate]);
      const fixedFindingId = fixedReconcile.observations[0]?.finding.id;
      if (!fixedFindingId) {
        throw new Error("Expected fixed finding id.");
      }
      const fixed = fixFindingByLocator(
        db,
        fixedFindingId,
        {
          actor: "agent",
          note: "Patched.",
          verifiedBy: ["pnpm run test"],
          commitRef: "abc1234",
        },
        HEAD,
      );
      expect(fixed.finding.status).toBe("fixed");
      expect(fixed.events.at(-1)?.eventType).toBe("fixed");

      const reopened = reopenFindingByLocator(
        db,
        fixedFindingId,
        {
          actor: "user",
          reason: "Regression.",
        },
        HEAD,
      );
      expect(reopened.finding.status).toBe("open");

      const deferred = deferFindingByLocator(
        db,
        fixedFindingId,
        {
          actor: "user",
          reason: "Later.",
        },
        HEAD,
      );
      expect(deferred.finding.status).toBe("deferred");
    });
  });

  it("numbers latest:N like the report, skipping findings hidden as dismissed", async () => {
    const dir = await createTempDir();
    await withFindingDatabase(dir, (db) => {
      const first = insertReview(db, { ...baseReview(), createdAt: "2026-01-01T00:00:00.000Z" });
      const hidden = reconcileReviewFindings(db, first.id, [candidate]).observations[0]!.finding;
      dismissFindingByLocator(db, hidden.id, { actor: "user", reason: "Noise." }, HEAD);

      const second = insertReview(db, { ...baseReview(), createdAt: "2026-01-02T00:00:00.000Z" });
      const shown = reconcileReviewFindings(db, second.id, [candidate, otherCandidate])
        .observations[1]!.finding;

      // The report hides the dismissed finding, so it prints the other one as Finding 1.
      expect(requireFindingDetail(db, "latest:1", HEAD).finding.id).toBe(shown.id);
      expect(() => requireFindingDetail(db, "latest:2", HEAD)).toThrow(LocatorNotFoundError);
    });
  });

  it("numbers a finding that was reopened before the review as shown", async () => {
    const dir = await createTempDir();
    await withFindingDatabase(dir, (db) => {
      const first = insertReview(db, { ...baseReview(), createdAt: "2026-01-01T00:00:00.000Z" });
      const finding = reconcileReviewFindings(db, first.id, [candidate]).observations[0]!.finding;
      deferFindingByLocator(db, finding.id, { actor: "user", reason: "Later." }, HEAD);
      reopenFindingByLocator(db, finding.id, { actor: "user", reason: "Now." }, HEAD);

      const second = insertReview(db, { ...baseReview(), createdAt: "2026-01-02T00:00:00.000Z" });
      reconcileReviewFindings(db, second.id, [candidate, otherCandidate]);
      // Deferring after the review does not renumber the report the user already read.
      deferFindingByLocator(db, finding.id, { actor: "user", reason: "Again." }, HEAD);

      expect(requireFindingDetail(db, "latest:1", HEAD).finding.id).toBe(finding.id);
    });
  });

  it("reads latest:N from the newest review of this checkout's HEAD", async () => {
    const dir = await createTempDir();
    await withFindingDatabase(dir, (db) => {
      const here = insertReview(db, { ...baseReview(), createdAt: "2026-01-01T00:00:00.000Z" });
      const mine = reconcileReviewFindings(db, here.id, [candidate]).observations[0]!.finding;
      // A newer review from another worktree, at a different commit, shares the database.
      const elsewhere = insertReview(db, {
        ...baseReview(),
        targetCommit: "def456",
        createdAt: "2026-01-02T00:00:00.000Z",
      });
      reconcileReviewFindings(db, elsewhere.id, [otherCandidate]);

      expect(requireFindingDetail(db, "latest:1", HEAD).finding.id).toBe(mine.id);
      expect(() => requireFindingDetail(db, "latest:1", { head: "0ff1ce" })).toThrow(
        "No review of this checkout's HEAD commit",
      );
      expect(() => requireFindingDetail(db, "latest:1", { head: null })).toThrow(
        LocatorNotFoundError,
      );
    });
  });

  it("numbers exactly the findings persistence kept actionable, for every lifecycle path", async () => {
    const dir = await createTempDir();
    const finding = (name: string): ReviewFinding => ({
      file: `src/${name}.ts`,
      line: 1,
      severity: "warning",
      confidence: "high",
      title: name,
      body: `${name} body.`,
      evidence: `${name}();`,
    });
    const names = ["dismissed", "deferred", "reopened", "regressed", "open"];
    const first = await persistTestReview(dir, {
      ...baseReview(),
      createdAt: "2026-01-01T00:00:00.000Z",
      findings: names.map(finding),
    });
    const id = (index: number) => first.reconcile.observations[index]!.finding.id;
    await withFindingDatabase(dir, (db) => {
      const reason = { actor: "user" as const, reason: "Fixture." };
      dismissFindingByLocator(db, id(0), reason, HEAD);
      deferFindingByLocator(db, id(1), reason, HEAD);
      deferFindingByLocator(db, id(2), reason, HEAD);
      reopenFindingByLocator(db, id(2), reason, HEAD);
      fixFindingByLocator(db, id(3), { actor: "user", note: "Fixed.", verifiedBy: ["test"] }, HEAD);
    });

    const second = await persistTestReview(dir, {
      ...baseReview(),
      createdAt: "2026-01-02T00:00:00.000Z",
      findings: [...names, "new"].map(finding),
    });
    // Reconcile's in-memory suppression decides what the report shows.
    const shown = second.reconcile.observations
      .filter((observation) => !observation.suppressed)
      .map((observation) => observation.finding.id);
    expect(shown).toHaveLength(4);
    await withFindingDatabase(dir, (db) => {
      expect(listReportedFindingIds(db, second.reviewId)).toEqual(shown);
      expect(requireFindingDetail(db, "latest:4", HEAD).finding.id).toBe(shown[3]);
    });
  });

  it("fails ambiguous and missing locators without mutating state", async () => {
    const dir = await createTempDir();
    await withFindingDatabase(dir, (db) => {
      const review = insertReview(db, baseReview());
      reconcileReviewFindings(db, review.id, [
        candidate,
        {
          ...candidate,
          file: "src/other.ts",
          title: "Other",
          body: "Other body.",
          evidence: "x();",
        },
      ]);

      expect(() => requireFindingDetail(db, "fnd_", HEAD)).toThrow(LocatorAmbiguousError);
      expect(() => requireFindingDetail(db, "latest:9", HEAD)).toThrow(LocatorNotFoundError);
      expect(listUnresolvedFindings(db)).toHaveLength(2);
    });
  });

  describe("archived findings", () => {
    const later = new Date(Date.now() + 15 * 86_400_000);

    it("keeps archived findings out of the backlog but lists them on request", async () => {
      const dir = await createTempDir();
      await withFindingDatabase(dir, (db) => {
        const review = insertReview(db, baseReview());
        const [fixedCandidate, openCandidate] = [
          { ...candidate, file: "src/fixed.ts", evidence: "fixed();" },
          { ...candidate, file: "src/open.ts", evidence: "open();" },
        ];
        const fixed = reconcileReviewFindings(db, review.id, [fixedCandidate, openCandidate])
          .observations[0]!.finding;
        fixFindingByLocator(db, fixed.id, {
          actor: "user",
          note: "Patched.",
          verifiedBy: ["pnpm run test"],
        });
        archiveStaleFindings(db, 14, later);

        expect(listUnresolvedFindings(db).map((item) => item.finding.fingerprint)).toHaveLength(1);
        const archived = listArchivedFindingItems(db);
        expect(archived).toHaveLength(1);
        expect(archived[0]?.finding.id).toBe(fixed.id);
        expect(archived[0]?.finding.archivedAt).toBe(later.toISOString());
        expect(archived[0]?.observation?.file).toBe("src/fixed.ts");
      });
    });

    it("resolves archived findings by id and shows when they were archived", async () => {
      const dir = await createTempDir();
      await withFindingDatabase(dir, (db) => {
        const review = insertReview(db, baseReview());
        const finding = reconcileReviewFindings(db, review.id, [candidate]).observations[0]!
          .finding;
        dismissFindingByLocator(db, finding.id, { actor: "user", reason: "Intended." });
        archiveStaleFindings(db, 14, later);

        const detail = requireFindingDetail(db, finding.id.slice(0, 12));
        expect(detail.finding.archivedAt).toBe(later.toISOString());
        expect(detail.events.map((event) => event.eventType)).toContain("dismissed");
      });
    });

    it("refuses lifecycle changes to an archived finding", async () => {
      const dir = await createTempDir();
      await withFindingDatabase(dir, (db) => {
        const review = insertReview(db, baseReview());
        const finding = reconcileReviewFindings(db, review.id, [candidate]).observations[0]!
          .finding;
        fixFindingByLocator(db, finding.id, {
          actor: "user",
          note: "Patched.",
          verifiedBy: ["pnpm run test"],
        });
        archiveStaleFindings(db, 14, later);

        expect(() =>
          reopenFindingByLocator(db, finding.id, { actor: "user", reason: "Regression." }),
        ).toThrow(/archived/);
        expect(requireFindingDetail(db, finding.id).finding.status).toBe("fixed");
      });
    });

    it("shows the archive event in the finding's history", async () => {
      const dir = await createTempDir();
      await withFindingDatabase(dir, (db) => {
        const review = insertReview(db, baseReview());
        const finding = reconcileReviewFindings(db, review.id, [candidate]).observations[0]!
          .finding;
        dismissFindingByLocator(db, finding.id, { actor: "user", reason: "Intended." });
        archiveStaleFindings(db, 14, later);

        expect(requireFindingDetail(db, finding.id).events.map((event) => event.eventType)).toEqual(
          ["observed", "dismissed", "archived"],
        );
      });
    });
  });
});

function baseReview() {
  return {
    targetKind: "last-commit" as const,
    targetRef: null,
    targetCommit: "abc123",
    diffHash: "hash",
    model: "provider/model",
    reasoning: "medium",
    depth: "default",
    sessionId: "session-findings-query",
    summary: "Needs work.",
  };
}

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "diffowl-findings-query-"));
  tempDirs.push(dir);
  await mkdir(dir, { recursive: true });
  return dir;
}
