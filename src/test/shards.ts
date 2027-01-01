import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * Seconds each slow file takes on the Windows CI runner. Unlisted files count as one second.
 *
 * Vitest assigns files to shards by path hash, which can put the slowest files together. These
 * only need to be roughly right: a stale number makes the shards uneven, never incomplete.
 */
const FILE_SECONDS = new Map([
  ["src/antigravity/executor.test.ts", 90],
  ["src/cli.integration.test.ts", 140],
  ["src/review/readiness.replay-problems.test.ts", 160],
  ["src/review/context.test.ts", 130],
  ["src/review/readiness.test.ts", 116],
  ["src/review/readiness.replay-fixes.test.ts", 100],
  ["src/review/readiness.replay.test.ts", 100],
  ["src/review/readiness.input-coverage.test.ts", 96],
  ["src/codex/review-runner.test.ts", 49],
  ["src/review/readiness.pre-existing.test.ts", 48],
  ["src/review/git-patches.test.ts", 43],
  ["src/review/readiness.policy.test.ts", 37],
  ["src/state/findings-summary.test.ts", 35],
  ["src/antigravity/runtime.test.ts", 30],
  ["src/eval/runner.test.ts", 28],
  ["src/opencode/client.retry.test.ts", 27],
  ["src/git/diff.test.ts", 25],
  ["src/claude/executor.test.ts", 21],
  ["src/cursor/worker.test.ts", 19],
  ["src/review/readiness.merges.test.ts", 19],
  ["src/experiments/codex-app-server/spike.test.ts", 14],
  ["src/codex/repository-guard.test.ts", 11],
  ["src/git/hooks.test.ts", 11],
  ["src/eval/identity-score.test.ts", 10],
  ["src/git/reachability.test.ts", 7],
  ["src/eval/identity-runner.test.ts", 5],
]);

const secondsFor = (path: string) => FILE_SECONDS.get(path) ?? 1;

/** Slowest first, so a long file never starts last and holds up its shard. */
export function slowestFirst(paths: string[]): string[] {
  return [...paths].sort((a, b) => secondsFor(b) - secondsFor(a) || (a < b ? -1 : 1));
}

/** Splits files into `count` shards, giving each file to the shard with the least work so far. */
export function assignShards(paths: string[], count: number): string[][] {
  const shards = Array.from({ length: count }, () => ({ seconds: 0, paths: new Array<string>() }));
  for (const path of slowestFirst(paths)) {
    const lightest = shards.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    lightest.paths.push(path);
    lightest.seconds += secondsFor(path);
  }
  return shards.map((shard) => shard.paths);
}

/**
 * The sequencer for a Vitest command line, or undefined for Vitest's own choice.
 *
 * Setting any sequencer makes Vitest ignore `--sequence.shuffle.files`, and it drops that option
 * before a sequencer could read it. So balance only sharded runs that did not ask to shuffle.
 */
export function sequencerFor(argv: string[]): typeof BalancedSequencer | undefined {
  const passed = (option: string) =>
    argv.some((argument) => argument.startsWith(option) && !argument.endsWith("=false"));
  return passed("--shard") && !passed("--sequence.shuffle") ? BalancedSequencer : undefined;
}

export class BalancedSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard } = this.ctx.config;
    if (!shard) return files;
    const paths = assignShards(files.map(this.#path), shard.count)[shard.index - 1];
    return files.filter((file) => paths?.includes(this.#path(file)));
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const order = slowestFirst(files.map(this.#path));
    return [...files].sort((a, b) => order.indexOf(this.#path(a)) - order.indexOf(this.#path(b)));
  }

  #path = (file: TestSpecification): string =>
    relative(this.ctx.config.root, file.moduleId).replaceAll("\\", "/");
}
