import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveV2Model } from "./v2-models.js";
import { waitForV2Value } from "./v2-readiness.js";

describe("OpenCode 2 model readiness", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps pinned models usable when advisory metadata is unavailable", async () => {
    const load = vi.fn(async () => {
      throw new Error("model catalog unavailable");
    });
    const signal = new AbortController().signal;
    await expect(resolveV2Model("openai/gpt-6-luna", false, load, signal)).resolves.toEqual({
      model: "openai/gpt-6-luna",
      metadata: undefined,
    });
    expect(load).not.toHaveBeenCalled();
    await expect(resolveV2Model("openai/gpt-6-luna", true, load, signal)).resolves.toEqual({
      model: "openai/gpt-6-luna",
      metadata: undefined,
    });
    expect(load).toHaveBeenCalledOnce();
  });

  it("waits for the requested provider's line in a cold location", async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce([{ provider: "other", id: "gpt-9-luna" }])
      .mockResolvedValueOnce([{ provider: "openai", id: "gpt-6-luna", released: 0 }]);
    const result = await resolveV2Model("openai/luna", false, load, new AbortController().signal);
    expect(result.model).toBe("openai/gpt-6-luna");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("starts the readiness retry budget after a slow first location open", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const ready = waitForV2Value(async () => {
      if (++calls === 1) {
        await new Promise((resolve) => setTimeout(resolve, 20000));
        return undefined;
      }
      return "ready";
    }, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(20100);
    await expect(ready).resolves.toBe("ready");
    expect(calls).toBe(2);
  });
});
