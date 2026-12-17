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
