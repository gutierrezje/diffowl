import { configDefaults, defineConfig } from "vitest/config";
import { gitTestEnvironment } from "./src/test/git-environment.mjs";
import { BalancedSequencer } from "./src/test/shards.ts";

export default defineConfig({
  test: {
    env: gitTestEnvironment,
    exclude: [...configDefaults.exclude, ".claude/worktrees/**"],
    sequence: { sequencer: BalancedSequencer },
  },
});
