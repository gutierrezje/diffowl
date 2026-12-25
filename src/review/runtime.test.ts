import { expect, it } from "vitest";
import { inspectReviewRuntimes } from "./runtime.js";

it("reports installed and missing backends in preference display order", async () => {
  const versions = {
    opencode: "2.5.1",
    codex: null,
    cursor: "1.0.31",
    claude: "2.1.3",
    antigravity: "1.5.32",
  };
  expect(await inspectReviewRuntimes(async (backend) => versions[backend])).toEqual(
    Object.entries(versions).map(([backend, version]) => ({ backend, version })),
  );
});

it("reports a failed check without losing the other backends", async () => {
  const error = new Error("synthetic cleanup failure");
  const runtimes = await inspectReviewRuntimes(async (backend) => {
    if (backend === "antigravity") throw error;
    return "1.0.0";
  });
  expect(runtimes.at(-1)).toEqual({ backend: "antigravity", version: null, error });
  expect(runtimes.slice(0, -1).every(({ version }) => version === "1.0.0")).toBe(true);
});
