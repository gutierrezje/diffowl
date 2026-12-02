import { describe, expect, it } from "vitest";
import {
  LocatorAmbiguousError,
  LocatorNotFoundError,
  parseLatestOrdinalLocator,
  resolveFindingIdFromCandidates,
  resolveLatestOrdinalFindingId,
} from "./locator.js";
import type { FindingRecord } from "../state/types.js";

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
  // The report prints tracked findings first, then findings that quoted no code.
  const reported = [findingA.id, findingB.id];

  it("maps the report's Finding N to the Nth tracked finding", () => {
    expect(resolveLatestOrdinalFindingId(2, reported, 1)).toBe(findingB.id);
  });

  it("rejects a number that the report gave to an untracked finding", () => {
    expect(() => resolveLatestOrdinalFindingId(3, reported, 1)).toThrow("no durable identity");
  });

  it("rejects a number past the report's issues", () => {
    expect(() => resolveLatestOrdinalFindingId(4, reported, 1)).toThrow(LocatorNotFoundError);
    expect(() => resolveLatestOrdinalFindingId(4, reported, 1)).not.toThrow("no durable identity");
  });
});
