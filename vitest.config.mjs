import { configDefaults, defineConfig } from "vitest/config";
import { gitTestEnvironment } from "./src/test/git-environment.mjs";
import { sequencerFor } from "./src/test/shards.ts";

const sequencer = sequencerFor(process.argv);

export default defineConfig({
  test: {
    env: gitTestEnvironment,
    exclude: [...configDefaults.exclude, ".claude/worktrees/**"],
    // Suites in several worktrees often overlap, and each worker starts Git and Node processes of
    // its own. Vitest's default of nearly every core then makes tests miss their deadlines.
    ...(!process.env.CI && { maxWorkers: "50%" }),
    ...(sequencer && { sequence: { sequencer } }),
  },
});
