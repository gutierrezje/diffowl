import { execFileSync } from "node:child_process";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";

// macOS's /usr/bin/git is a launcher that finds the real Git and starts it as a second program.
// The tests run Git thousands of times, so put the real one first.
const directGit =
  process.platform === "darwin"
    ? {
        PATH: [
          execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
          process.env.PATH,
        ].join(delimiter),
      }
    : {};

// Child Git commands inherit this environment; repository-local configuration
// remains available to the hook and worktree integration tests.
export const gitTestEnvironment = {
  ...directGit,
  GIT_CONFIG_GLOBAL: fileURLToPath(new URL("./gitconfig", import.meta.url)),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "0",
  GIT_CONFIG_PARAMETERS: "",
  GIT_TEMPLATE_DIR: "",
};
