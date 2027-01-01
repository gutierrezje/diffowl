import { describe, expect, it } from "vitest";
import type { ModelListItem } from "@cursor/sdk";
import { selectCursorModel, summarizeCursorModels } from "./models.js";

describe("Cursor model catalog", () => {
  it("lists native reasoning options from catalog variants", () => {
    const catalog: ModelListItem[] = [
      {
        id: "grok-4.7",
        displayName: "Grok 4.7",
        parameters: [
          {
            id: "reasoning_effort",
            values: [{ value: "low" }, { value: "high" }],
          },
        ],
        variants: [
          { displayName: "Low", params: [{ id: "reasoning_effort", value: "low" }] },
          { displayName: "High", params: [{ id: "reasoning_effort", value: "high" }] },
          { displayName: "High fast", params: [{ id: "reasoning_effort", value: "high" }] },
        ],
      },
      { id: "composer-2.5", displayName: "Composer 2.5" },
    ];

    expect(summarizeCursorModels(catalog)).toEqual([
      { id: "grok-4.7", name: "Grok 4.7", reasoning: ["low", "high"] },
      { id: "composer-2.5", name: "Composer 2.5", reasoning: [] },
    ]);
  });

  it("uses the canonical ID for a unique aliases[] value before line matching", () => {
    const catalog: ModelListItem[] = [
      { id: "claude-fable-5-2", displayName: "Fable 5.2" },
      { id: "claude-fable-5", displayName: "Fable 5", aliases: ["fable"] },
    ];

    expect(selectCursorModel("fable", catalog)).toEqual({ model: { id: "claude-fable-5" } });
  });

  it("resolves bare stable lines through the shared selector", () => {
    const catalog: ModelListItem[] = [
      { id: "grok-4.6", displayName: "Grok 4.6" },
      { id: "grok-4.7", displayName: "Grok 4.7" },
    ];

    expect(selectCursorModel("grok", catalog)).toEqual({ model: { id: "grok-4.7" } });
  });

  it("rejects ambiguous aliases and preserves an unknown explicit ID", () => {
    const catalog: ModelListItem[] = [
      { id: "claude-opus-5", displayName: "Opus 5", aliases: ["opus"] },
      { id: "claude-opus-5-2", displayName: "Opus 5.2", aliases: ["opus"] },
    ];

    expect(() => selectCursorModel("opus", catalog)).toThrow("ambiguous");
    expect(selectCursorModel("custom-model", catalog)).toEqual({ model: { id: "custom-model" } });
  });

  it.each(["effort", "reasoning", "reasoning_effort", "thinking"])(
    "applies an explicitly requested %s parameter from catalog variants",
    (parameter) => {
      const catalog: ModelListItem[] = [
        {
          id: "model-id",
          displayName: "Model",
          parameters: [{ id: parameter, values: [{ value: "medium" }, { value: "high" }] }],
          variants: [
            { displayName: "Medium", params: [{ id: parameter, value: "medium" }] },
            { displayName: "High", params: [{ id: parameter, value: "high" }] },
          ],
        },
      ];

      expect(selectCursorModel("model-id", catalog, "high")).toEqual({
        model: { id: "model-id", params: [{ id: parameter, value: "high" }] },
      });
    },
  );

  it.each(["effort", "reasoning_effort"])(
    "changes %s without overriding the default thinking setting",
    (id) => {
      const params = (effort: string, thinking: string) => [
        { id: "thinking", value: thinking },
        { id, value: effort },
      ];
      const catalog: ModelListItem[] = [
        {
          id: "model",
          displayName: "Model",
          variants: [
            { displayName: "Default", isDefault: true, params: params("medium", "true") },
            { displayName: "High", params: params("high", "false") },
            { displayName: "High with thinking", params: params("high", "true") },
          ],
        },
      ];
      expect(selectCursorModel("model", catalog, "high").model.params).toEqual(
        params("high", "true"),
      );
      expect(summarizeCursorModels(catalog)[0]?.reasoning).toEqual(["medium", "high"]);
    },
  );

  it("preserves default-compatible params and avoids fast or max variants when setting effort", () => {
    const catalog: ModelListItem[] = [
      {
        id: "grok-4.7",
        displayName: "Grok 4.7",
        variants: [
          {
            displayName: "Default",
            isDefault: true,
            params: [
              { id: "context", value: "200k" },
              { id: "reasoning_effort", value: "medium" },
              { id: "fast", value: "false" },
            ],
          },
          {
            displayName: "High",
            params: [
              { id: "context", value: "200k" },
              { id: "reasoning_effort", value: "high" },
              { id: "fast", value: "false" },
            ],
          },
          {
            displayName: "High fast",
            params: [
              { id: "context", value: "200k" },
              { id: "reasoning_effort", value: "high" },
              { id: "fast", value: "true" },
            ],
          },
          {
            displayName: "High 500k",
            params: [
              { id: "context", value: "500k" },
              { id: "reasoning_effort", value: "high" },
              { id: "fast", value: "false" },
            ],
          },
          {
            displayName: "High max",
            isMaxMode: true,
            params: [
              { id: "context", value: "200k" },
              { id: "reasoning_effort", value: "high" },
              { id: "fast", value: "false" },
            ],
          },
        ],
      },
    ];

    expect(selectCursorModel("grok-4.7", catalog, "high")).toEqual({
      model: {
        id: "grok-4.7",
        params: [
          { id: "context", value: "200k" },
          { id: "reasoning_effort", value: "high" },
          { id: "fast", value: "false" },
        ],
      },
    });
  });

  it("sends a single fixed plan variant when no reasoning override is requested", () => {
    const catalog: ModelListItem[] = [
      {
        id: "restricted-model",
        displayName: "Restricted Model",
        variants: [
          {
            displayName: "Fixed",
            isMaxMode: true,
            params: [
              { id: "context", value: "500k" },
              { id: "reasoning_effort", value: "high" },
            ],
          },
        ],
      },
    ];

    expect(selectCursorModel("restricted-model", catalog)).toEqual({
      model: {
        id: "restricted-model",
        params: [
          { id: "context", value: "500k" },
          { id: "reasoning_effort", value: "high" },
        ],
        maxMode: true,
      },
    });
  });

  it("warns and uses provider defaults for unsupported reasoning overrides", () => {
    const catalog: ModelListItem[] = [
      {
        id: "grok-4.7",
        displayName: "Grok 4.7",
        variants: [
          { displayName: "Low", params: [{ id: "reasoning_effort", value: "low" }] },
          { displayName: "High", params: [{ id: "reasoning_effort", value: "high" }] },
        ],
      },
    ];

    expect(selectCursorModel("grok-4.7", catalog, "xhigh")).toEqual({
      model: { id: "grok-4.7" },
      warning: expect.stringContaining('does not advertise reasoning variant "xhigh"'),
    });
    expect(selectCursorModel("custom-model", catalog, "high")).toEqual({
      model: { id: "custom-model" },
      warning: expect.stringContaining('does not advertise reasoning variant "high"'),
    });
  });

  it("uses a parameter definition when the catalog has no variant combinations", () => {
    const catalog: ModelListItem[] = [
      {
        id: "model-id",
        displayName: "Model",
        parameters: [
          { id: "thinking", values: [{ value: "low" }, { value: "high" }] },
          { id: "context", values: [{ value: "200k" }, { value: "500k" }] },
        ],
      },
    ];

    expect(selectCursorModel("model-id", catalog, "high")).toEqual({
      model: { id: "model-id", params: [{ id: "thinking", value: "high" }] },
    });
  });

  it("rejects an unavailable bare model line", () => {
    expect(() => selectCursorModel("grok", [])).toThrow("unavailable");
  });
});
