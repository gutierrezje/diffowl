import { describe, expect, it } from "vitest";
import { nearbyLines } from "./nearby.js";

describe("nearbyLines", () => {
  it("renders overlapping windows once in source order and anchors deletions at EOF", () => {
    const content = "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\n";

    expect(nearbyLines(content, [2, 3, 7], 1_000, 1)).toEqual({
      text: "1: one\n2: two\n3: three\n4: four\n5: five\n6: six",
      truncated: false,
    });
  });

  it("keeps context around separate changes when an earlier line is very long", () => {
    const content = [
      "x".repeat(500),
      "before A",
      "change A",
      "after A",
      "between",
      "before B",
      "change B",
      "after B",
    ].join("\n");

    const excerpt = nearbyLines(content, [3, 7], 90, 2);

    expect(excerpt.truncated).toBe(true);
    expect(excerpt.text.length).toBeLessThanOrEqual(90);
    expect(excerpt.text).toContain("2: before A");
    expect(excerpt.text).toContain("3: change A");
    expect(excerpt.text).toContain("6: before B");
    expect(excerpt.text).toContain("7: change B");
  });

  it("retains later changes even when an anchor itself exceeds the budget", () => {
    const content = ["x".repeat(500), "after A", "between", "change B", "after B"].join("\n");

    const excerpt = nearbyLines(content, [1, 4], 50, 1);

    expect(excerpt.truncated).toBe(true);
    expect(excerpt.text.length).toBeLessThanOrEqual(50);
    expect(excerpt.text).toContain("2: after A");
    expect(excerpt.text).toContain("4: change B");
  });

  it("handles empty files, absent anchors, and a zero character budget", () => {
    expect(nearbyLines("", [1], 100, 1)).toEqual({ text: "", truncated: false });
    expect(nearbyLines("one\n", [], 100, 1)).toEqual({ text: "", truncated: false });
    expect(nearbyLines("one\n", [1], 0, 1)).toEqual({ text: "", truncated: true });
  });
});
