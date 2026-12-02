import { describe, expect, it } from "vitest";
import {
  LocatorAmbiguousError,
  LocatorNotFoundError,
  parseLatestOrdinalLocator,
  resolveFindingIdFromCandidates,
  resolveLatestOrdinalFindingId,
} from "./locator.js";
import type { FindingObservationRecord, FindingRecord } from "../state/types.js";

const findingA: FindingRecord = {
  id: "fnd_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  fingerprint: "v1:a",
  status: "open",
  firstReviewId: "rev_test",
  lastReviewId: "rev_test",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const findingB: FindingRecord = {
  ...findingA,
  id: "fnd_bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee",
  fingerprint: "v1:b",
};

describe("parseLatestOrdinalLocator", () => {
  it("parses latest:N locators", () => {
    expect(parseLatestOrdinalLocator("latest:1")).toBe(1);
    expect(parseLatestOrdinalLocator(" latest:3 ")).toBe(3);
  });

  it("returns null for non-latest locators", () => {
    expect(parseLatestOrdinalLocator("fnd_abc")).toBeNull();
  });

  it("rejects invalid latest ordinals", () => {
    expect(() => parseLatestOrdinalLocator("latest:0")).toThrow(LocatorNotFoundError);
  });
});

describe("resolveFindingIdFromCandidates", () => {
  it("resolves a full finding id", () => {
    expect(resolveFindingIdFromCandidates(findingA.id, [findingA, findingB])).toBe(findingA.id);
  });

  it("resolves an unambiguous id prefix", () => {
    expect(resolveFindingIdFromCandidates("fnd_aaaaaaaa", [findingA, findingB])).toBe(findingA.id);
  });

  it.each(["", "  "])("rejects a blank locator even with one finding", (locator) => {
    expect(() => resolveFindingIdFromCandidates(locator, [findingA])).toThrow("Enter a finding ID");
  });

  it("throws when a prefix is ambiguous", () => {
    expect(() => resolveFindingIdFromCandidates("fnd_", [findingA, findingB])).toThrow(
      LocatorAmbiguousError,
    );
  });

  it("throws when no finding matches", () => {
    expect(() => resolveFindingIdFromCandidates("fnd_missing", [findingA])).toThrow(
      LocatorNotFoundError,
    );
  });
});

describe("resolveLatestOrdinalFindingId", () => {
  const observations: FindingObservationRecord[] = [
    {
      id: 1,
      reviewId: "rev_test",
      findingId: findingA.id,
      file: "src/a.ts",
      line: 1,
      severity: "warning",
      confidence: "high",
      title: "First",
      body: "Body",
      evidence: null,
      symbolKey: null,
      ordinal: 1,
      classification: "new",
    },
    {
      id: 2,
      reviewId: "rev_test",
      findingId: findingB.id,
      file: "src/b.ts",
      line: 2,
      severity: "info",
      confidence: "medium",
      title: "Second",
      body: "Body",
      evidence: null,
      symbolKey: null,
      ordinal: 2,
      classification: "new",
    },
  ];

  const markdown = [
    "---",
    "diffowl:",
    "  review_id: rev_test",
    "  project_root: /project",
    "---",
    `#### Finding 1 (\`${findingA.id}\`) — **new**`,
    `#### Finding 2 (\`${findingB.id}\`) — **new**`,
  ].join("\n");
  const resolve = (ordinal: number, report = markdown) =>
    resolveLatestOrdinalFindingId(ordinal, report, "rev_test", "/project", observations);

  it("accepts legacy reports whose printed numbers agree with the observations", () => {
    expect(resolve(2)).toBe(findingB.id);
    expect(() => resolve(3, `${markdown}\n#### Finding 3`)).toThrow("no durable identity");
  });

  it("rejects an unverifiable report or a numbering change without a published index", () => {
    expect(() => resolve(1, "broken report")).toThrow(LocatorNotFoundError);
    expect(() => resolve(1, markdown.replace(findingA.id, findingB.id))).toThrow(
      LocatorNotFoundError,
    );
  });

  it("throws when the ordinal is missing", () => {
    expect(() => resolve(9)).toThrow(LocatorNotFoundError);
  });
});
