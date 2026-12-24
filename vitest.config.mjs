import { configDefaults, defineConfig } from "vitest/config";
import { gitTestEnvironment } from "./src/test/git-environment.mjs";
import { sequencerFor } from "./src/test/shards.ts";

const sequencer = sequencerFor(process.argv);

export default defineConfig({
  test: {
    env: gitTestEnvironment,
    exclude: [...configDefaults.exclude, ".claude/worktrees/**"],
    ...(sequencer && { sequence: { sequencer } }),
  },
});
