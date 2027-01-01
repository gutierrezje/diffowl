import { globSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assignShards, BalancedSequencer, sequencerFor } from "./shards.js";

const projectRoot = join(import.meta.dirname, "../..");
const files = globSync("src/**/*.test.ts", { cwd: projectRoot }).map((path) =>
  path.replaceAll("\\", "/"),
);

describe("test shards", () => {
  it.each([1, 2, 3, 4, 200])("runs every test file exactly once across %i shards", (count) => {
    const shards = assignShards(files, count);

    expect(shards).toHaveLength(count);
    expect(shards.flat().sort()).toEqual([...files].sort());
  });

  it("assigns the same files whatever order they are discovered in", () => {
    expect(assignShards([...files].reverse(), 3)).toEqual(assignShards(files, 3));
  });

  it("separates the slowest files", () => {
    const shards = assignShards(files, 3);
    const shardOf = (path: string) => shards.findIndex((shard) => shard.includes(path));

    const slowest = [
      "src/cli.integration.test.ts",
      "src/review/context.test.ts",
      "src/review/readiness.replay-problems.test.ts",
    ];
    expect(new Set(slowest.map(shardOf)).size).toBe(3);
  });

  it("balances only sharded runs", () => {
    expect(sequencerFor(["run", "--shard=1/3"])).toBe(BalancedSequencer);
    expect(sequencerFor(["run", "--shard", "1/3"])).toBe(BalancedSequencer);
    expect(sequencerFor(["run", "--shard=1/3", "--sequence.shuffle=false"])).toBe(
      BalancedSequencer,
    );
    expect(sequencerFor(["run"])).toBeUndefined();
  });

  it.each(["--sequence.shuffle", "--sequence.shuffle.files", "--sequence.shuffle.files=true"])(
    "leaves file order to Vitest with %s",
    (flag) => {
      expect(sequencerFor(["run", flag])).toBeUndefined();
      expect(sequencerFor(["run", "--shard=1/3", flag])).toBeUndefined();
    },
  );
});
