import { describe, expect, it } from "vitest";
import { selectModelLine } from "./model-lines.js";

describe("selectModelLine", () => {
  it("prefers an exact ID over an alias collision", () => {
    const catalog = [
      { id: "claude-fable-5-2", aliases: ["claude-fable-5"] },
      { id: "claude-fable-5", aliases: ["fable"] },
    ];

    expect(selectModelLine("claude-fable-5", catalog)).toEqual({
      kind: "selected",
      model: "claude-fable-5",
      candidate: catalog[1],
    });
  });

  it("resolves a unique aliases[] value before ranking a model line", () => {
    const catalog = [{ id: "claude-fable-5", aliases: ["fable"] }, { id: "claude-fable-5-2" }];

    expect(selectModelLine("fable", catalog)).toEqual({
      kind: "selected",
      model: "fable",
      candidate: catalog[0],
    });
  });

  it("keeps singular alias support and reports aliases[] collisions", () => {
    expect(selectModelLine("auto", [{ id: "default", alias: "auto" }])).toMatchObject({
      kind: "selected",
      candidate: { id: "default" },
    });

    expect(
      selectModelLine("opus", [
        { id: "claude-opus-5", aliases: ["opus"] },
        { id: "claude-opus-5-2", aliases: ["opus"] },
      ]),
    ).toEqual({ kind: "ambiguous" });
  });

  it("continues to select the latest stable model in a bare line", () => {
    const catalog = [{ id: "grok-4.6" }, { id: "grok-4.7" }];

    expect(selectModelLine("grok", catalog)).toMatchObject({
      kind: "selected",
      model: "grok-4.7",
      candidate: { id: "grok-4.7" },
    });
  });
});
