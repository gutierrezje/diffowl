# DiffOwl how-to guides

These guides assume DiffOwl is installed and `diffowl init` has run in your repository. To start from nothing, follow [Run your first review](../README.md#run-your-first-review). For every flag and setting, see the [reference](reference.md).

## Set up a review backend

DiffOwl uses OpenCode unless you select another backend. The backend and model choice stay in `.git/diffowl/preferences.yml`, which Git never commits, so each person picks their own. To select a backend before you run `diffowl init`, run `diffowl backend <name>` first.

### OpenCode

1. Install OpenCode and connect a model provider:

   ```bash
   npm install --global @opencode/cli
   opencode
   ```

2. Select OpenCode and pick a model from your connected providers:

   ```bash
   diffowl backend opencode
   diffowl init
   ```

OpenCode model IDs have the form `provider/model`. Reviews and the model picker start the local OpenCode server as needed. Once running, the server stays available to other reviews even if model discovery fails. To manage the server yourself, set `server.auto_start: false` in `.diffowl.yml` and use `diffowl server start`, `diffowl server status`, and `diffowl server stop`.

Use OpenCode 2. OpenCode 1.3.0 and later still works, but it is deprecated, and [you should upgrade](#upgrade-from-opencode-1). Use `diffowl server start` so DiffOwl can supply its review agents and local server authentication. If an existing server lacks the review agent, stop that server and restart it through DiffOwl. DiffOwl checks the agent and session permissions before sending the diff.

For status, model discovery and reviews, both versions must listen on `127.0.0.1` and run under your OS account. DiffOwl checks that each new connection reaches the same process before sending review data. On macOS and Linux, install `lsof` if it is missing. On Windows, the check uses PowerShell. Use the native OpenCode binary or a current npm install of `opencode-ai` or `@opencode/cli`. DiffOwl requires the process it starts to own the listening socket. Upgrade older launchers that spawn a separate server process.

Before restarting either version or sending OpenCode 2 credentials, DiffOwl also verifies that the executable matches the installation on `PATH`. If you replaced the executable, stop the previous server manually and run `diffowl server start`.

For OpenCode 2, DiffOwl uses `OPENCODE_PASSWORD` or `OPENCODE_SERVER_PASSWORD` when configured. Otherwise it creates a random password in `~/.diffowl/opencode/<port>.password` with owner-only permissions on Unix. The password persists across restarts so other checkouts can use the same local server. To rotate it, stop the server, remove that port’s password file and start the server again.

#### Upgrade from OpenCode 1

OpenCode 1 support is deprecated, and an upcoming DiffOwl release will remove it. Your DiffOwl backend and model choices stay the same.

1. Stop the OpenCode 1 server while version 1 is still installed:

   ```bash
   diffowl server stop
   ```

2. Remove OpenCode 1 the way you installed it. Both versions use the `opencode` command, so they cannot share a `PATH`. For npm:

   ```bash
   npm uninstall --global opencode-ai
   ```

3. Back up `~/.local/share/opencode` if you might return to OpenCode 1. OpenCode 2 uses the same database and migrates it the first time it runs.

4. Install OpenCode 2, then run it. It imports supported logins from OpenCode 1, so check that your model provider is connected, and sign in again if a review reports an authentication error:

   ```bash
   npm install --global @opencode/cli
   opencode
   ```

5. Start the new server and confirm that it reports version 2:

   ```bash
   diffowl server start
   diffowl server status
   ```

If OpenCode 2 is already installed but `diffowl server status` reports server version 1, the old server is still running. Run `diffowl server stop`, then `diffowl server start`.

OpenCode 2 reads the same configuration, but it does not run OpenCode 1 plugins. If a plugin connects your model provider, check that it supports OpenCode 2 before you upgrade. The [OpenCode migration guide](https://opencode.ai/v2/docs/migrate-v1) lists the other changes.

### Codex

Codex reviews use the local Codex CLI and its existing ChatGPT sign-in.

```bash
codex
diffowl backend codex
diffowl model gpt-5-codex
```

Run `codex` once to sign in, then exit. Codex model IDs are bare IDs, without a provider prefix.

### Claude Code

Claude Code reviews use the installed Claude CLI and its local authentication. DiffOwl has no separate Claude sign-in command.

```bash
claude auth login
diffowl backend claude
diffowl model sonnet
```

The model can be an alias such as `sonnet` or a full model ID. See the [Claude adapter notes](../src/claude/README.md) for its runtime and tool policy.

### Antigravity

Antigravity reviews require a trusted installation of `agy`. DiffOwl checks that the CLI left nothing running before it accepts a review. On macOS and Linux it checks the CLI’s process group, so it cannot track helpers that detach into a separate session. On Windows it runs the CLI in a Job Object, so Windows tracks every process the CLI starts and stops them all when the command ends or you cancel. This adds about a second for each `agy` command, usually three per review. A helper that a Windows service starts for the CLI, such as a scheduled task, is not tracked.

On Windows, the directory that contains `agy.exe` must be on `PATH`, or `DIFFOWL_ANTIGRAVITY_EXECUTABLE` must hold the full path of that file. DiffOwl runs that file directly and does not use a wrapper such as `agy.cmd`, even if `agy` works in your terminal.

DiffOwl keeps your own `agy` customizations, such as hooks, MCP servers, plugins, rules and skills, out of reviews.

On macOS and Windows, this needs no setup. DiffOwl gives `agy` an empty profile for each review and stops it from searching the folders above its workspace. You stay signed in, and your own profile is not used. On macOS, the empty profile links to your `~/Library/Keychains` folder, because `agy` keeps its sign-in there.

On Linux, use a clean profile. DiffOwl checks for known customization paths, including a nonempty `~/.agents/skills`, and refuses to launch when it finds one. It leaves your profile untouched. It also refuses a temporary directory that has agent configuration, such as `.agents` or `AGENTS.md`, in it or any parent. Set `TMPDIR` to use another one.

Sign in with `agy login`. Check `agy login --status` (available since 1.5.28) and run `agy models`. Substitute an available slug in the commands below. DiffOwl has been tested with `agy` 1.5.32, with 1.6.3 on Windows, and with 1.6.7 on macOS.

```bash
diffowl backend antigravity
diffowl model gemini-4-neon-high
diffowl review --staged
```

For a single review, run `diffowl review --staged --backend antigravity --model gemini-4-neon-high`. Use `--author gemini` or `DIFFOWL_AUTHOR=gemini` when Gemini wrote the change. For a Claude model in Antigravity, use `--author claude`.

At default depth, the reviewer can ask DiffOwl to search for literal text and read excerpts. DiffOwl reads tracked files from the Git index for staged reviews and from the reviewed commit for commit and branch reviews. Unstaged edits stay out of these results. The same rules apply to automatic reviews and hooks.

Use `--depth shallow` for a context-only review. Shallow reviews do not establish readiness coverage.

DiffOwl starts `agy` in a temporary workspace outside the repository. The agent can use only `finish` to request more context or submit the report. DiffOwl sends the diff and any excerpts on stdin. It rejects other tool activity, unexpected workspace files and changes to the checkout. It compares metadata for ignored files, saved preferences and the automatic reviewer list without opening them. DiffOwl’s own review output and hook activity are excluded.

The CLI confirms the model it initialized. It does not identify the serving model in the final result, so DiffOwl leaves `effective_model` null in JSON. A conflicting effort override fails. Choose a matching slug or run `diffowl reasoning --reset`.

<a id="cursor"></a>

### Grok Build (Cursor SDK)

Use `grok-build` for Grok Build in commands and reviewer lists. Its earlier name, `cursor`, still works everywhere. The SDK needs a separate sign-in from the Cursor CLI. If you already have a key, set `CURSOR_API_KEY` and skip the login command.

```bash
diffowl grok-build login
diffowl grok-build models
diffowl backend grok-build
diffowl model grok-4.7
```

Choose a model ID from your account’s list. The last column shows the reasoning options for models that offer them. To try one on a single review, run `diffowl review --staged --reasoning high`. To save it for this model, run `diffowl reasoning high`.

`diffowl grok-build login` creates an expiring API key in Cursor’s credential store. Usage is billed to that account. Run `diffowl grok-build status` to check which sign-in method the SDK uses without printing the key.

## Review the right change

| To review                              | Run                             |
| -------------------------------------- | ------------------------------- |
| The last commit                        | `diffowl`                       |
| Staged changes, before you commit      | `diffowl review --staged`       |
| One specific commit                    | `diffowl review --commit <ref>` |
| A branch, against the default branch   | `diffowl review --base`         |
| A branch, against a base that you name | `diffowl review --base <ref>`   |

To review only part of your work before you commit, stage it first:

```bash
git add -p
diffowl review --staged
```

To try another model or backend for one review without changing your saved choice, pass `--model` and `--backend`:

```bash
diffowl review --staged --backend claude --model sonnet
```

If a review times out, retry with less context:

```bash
diffowl review --staged --depth shallow
```

## Review a branch before you open a pull request

Run a branch review. It covers the same committed changes as the pull request:

```bash
diffowl review --base main
```

Branch review compares the merge base with `HEAD`. It does not include staged or unstaged changes, so commit your work first. To confirm that the branch is ready afterward, see [Check that a branch is ready for handoff](#check-that-a-branch-is-ready-for-handoff).

## Record what happened to a finding

1. List the open findings:

   ```bash
   diffowl findings
   ```

2. Read one finding in full. You can name it by ID, by a unique ID prefix, or as `latest:N`, the number that the newest review of your current commit printed:

   ```bash
   diffowl findings show fnd_abc
   diffowl findings show fnd_abc --review rev_def --format json
   ```

Without `--review`, an ID shows the newest observation from any review. To inspect the observation named by a readiness `blocking_findings` entry, pass that entry's `review_id` with the finding ID. `latest:N` selects the observation from the current checkout's newest `HEAD` review automatically.

3. Record the outcome:

   ```bash
   diffowl findings fix fnd_abc --note "Added a null guard." --verified-by "pnpm run test"
   diffowl findings dismiss fnd_abc --reason "The caller already validates this value."
   diffowl findings defer fnd_abc --reason "Blocked by an upstream change."
   diffowl findings reopen fnd_abc --reason "The bug returned in a new path."
   ```

`fix` requires at least one `--verified-by` command. Commit the fix first, and name the finding by ID, because `latest:N` stops working after the commit. DiffOwl refuses to mark a finding fixed in the same code that the review read. A deferred finding still blocks readiness; when you are ready to handle it, `reopen` it, then `fix` or `dismiss` it. Recording an outcome does not run a review. To get new model analysis, run `diffowl review` again.

## Have a coding agent resolve findings

The optional `diffowl-resolve` skill lets a coding agent check each finding against the current code instead of trusting the review. The agent fixes confirmed problems and records dismissals and deferrals.

1. Install the skill:

   ```bash
   npx skills add gutierrezje/diffowl --skill diffowl-resolve
   ```

2. Restart or reload your agent.

3. Ask the agent:

   ```text
   Resolve the latest DiffOwl review.
   ```

You can also ask it to investigate one finding or resolve every open finding.

If the agent does not load the skill, run `npx skills list` to confirm that it is installed, then restart the agent.

## Review every commit automatically

Install the post-commit hook:

```bash
diffowl hook install
```

The hook queues each commit and returns control to your terminal at once. Review output goes to `.diffowl/hook.log`. If a hook review fails, it stays pending and runs again after a later commit. The next foreground DiffOwl command also prints a retry command.

To check or remove the hook:

```bash
diffowl hook status
diffowl hook uninstall
```

DiffOwl adds its section to an existing shell hook. If your post-commit hook is written in another language, run `diffowl hook-run` from it instead.

If your repository uses Husky, the first install adds a portable bridge to the tracked `.husky/post-commit` file. Commit that bridge if every contributor should run DiffOwl. The paths to Node and DiffOwl on your machine stay in local Git hook state, so later installs and upgrades do not change the tracked file. A linked worktree without its own launcher uses the one from the main checkout. Uninstalling in a linked worktree removes only that worktree's launcher.

To show the open finding summary when a Claude Code session starts, install the agent hook:

```bash
diffowl agent-hook install --client claude
```

If you write code in Antigravity, Cursor or OpenCode, install the [author hook](reference.md#author-hooks) so DiffOwl can pick a reviewer from another model family:

```bash
diffowl agent-hook install --client opencode
```

## Check that a branch is ready for handoff

Run the readiness query against the base branch:

```bash
diffowl readiness --base main
```

The branch is ready when three things are true. A full branch review and any later repair reviews cover every committed change. The worktree is clean. No blocking finding is left. Fixed and dismissed findings do not block. Open, deferred, and regressed findings do.

If the result is not ready, follow the next action that it prints, then run the query again. Readiness never starts a review and never changes repository state.

Agents use the JSON form and follow its `next_action` field:

```bash
diffowl readiness --base main --format json
```

The [agent handoff workflow](agent-handoff.md) has the full loop and adapters for Codex, Claude Code, Cursor, and other agents. `diffowl init` can add the same instructions to `AGENTS.md`. The [readiness contract](readiness-contract.md) defines the policy and its limits.

## Show the result on a GitHub pull request

`diffowl publish` tells everyone on a pull request what DiffOwl reviewed and how its findings were handled, in one comment. It needs the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`. It does not run a review.

1. Review the branch, push it, and open the pull request.

2. Preview the comment:

   ```bash
   diffowl publish --dry-run
   ```

3. Post it:

   ```bash
   diffowl publish
   ```

DiffOwl finds the open pull request for your current branch. To name one, use `--pr 123`. Run the command again after you push or handle findings, and it updates the same comment. To skip that step, [turn on automatic updates](#keep-the-comment-current-automatically).

The comment says how much of the branch was reviewed, at which commit, and by which model. It names the commits that no current review covers and counts the findings:

> **DiffOwl** reviewed this branch at `abc1234`, except 1 commit: 6 findings, 4 fixed, 2 dismissed, none open. No current review covers `abc1234`. Reviewer: `codex:gpt-6.3-astra`.

To describe the findings that are not fixed, use `--include-findings`. It adds each title and location, and the reason you recorded when you dismissed or deferred a finding. Check those reasons in the preview, because on a public repository anyone can read them. If you verified a finding as pre-existing, its bug is already in the base branch, so a person must confirm in a terminal before DiffOwl posts it. GitHub keeps the edit history of a comment, so publishing again without the option does not erase details that you already posted.

To include findings every time, run `diffowl publish include-findings on`. For one run without them, use `--no-include-findings`.

### Keep the comment current automatically

```bash
diffowl publish auto on
```

DiffOwl then updates the comment in the background after a review finishes, a finding changes, or you push. If a pull request that you opened has no comment yet, DiffOwl posts one after the first finished review. You and your agents do not need to run `diffowl publish`.

The setting is yours alone: it applies to this repository and its worktrees, and Git never commits it. An update never starts a review, and a failed one never blocks a commit or a push. To see what happened, read `.diffowl/hook.log`. To stop, run `diffowl publish auto off`.

If you also turned on `include-findings`, updates post finding titles and your dismissal reasons without a preview.

## Switch from npm to Homebrew

Remove the npm copies first. Otherwise an older copy can run instead of the Homebrew one, and `brew link` fails if Homebrew's own npm installed it.

1. List every installed copy:

   ```bash
   which -a diffowl
   ```

2. Remove the copy that Homebrew's npm installed. Use the full path, because plain `npm` can belong to nvm or another Node:

   ```bash
   "$(brew --prefix)/bin/npm" uninstall --global diffowl
   ```

   Remove any other copies with the `npm` in the same directory as each one.

3. Install DiffOwl:

   ```bash
   brew install gutierrezje/tap/diffowl
   ```

   Homebrew asks you to trust the formula the first time. Use the full name, because `brew install diffowl` fails until you trust it.

4. In each repository, reinstall the hooks you use:

   ```bash
   diffowl hook install
   diffowl agent-hook install --client claude
   ```

Your reviews, findings, and settings stay in each repository. To update later, run `brew upgrade gutierrezje/tap/diffowl`. The hooks keep working after an upgrade.

## Use DiffOwl in scripts and CI

To read a review from a script, ask for the versioned JSON document:

```bash
diffowl review --base --format json
```

To fail a script when actionable findings remain, add `--fail-on-findings`. The command exits with code 1 in that case:

```bash
diffowl review --base --fail-on-findings
```

To make that the default for the repository, set `gate.fail_on_findings: true` in `.diffowl.yml`.

In review JSON, `review.target` identifies the requested scope. `review.status: "resolved"` means this review reported no actionable findings. Check `diagnostics` separately for incomplete input. Check `suppressed.lifecycle` for separate deferred and dismissed counts. The diagnostic includes a `diffowl findings show <id>` command for the first deferred finding, including in staged reviews. Use `--verbose` to include all hidden details and `diffowl readiness --base <ref> --format json` for branch-wide coverage and blockers.

To read the finding backlog, use `--format json` with `diffowl findings list`, `diffowl findings show`, or `diffowl findings summary`.

## Fix common problems

- **No models found.** Run `opencode`, connect or re-authenticate a provider, then run `diffowl init` again.
- **Codex runtime missing.** Install the Codex CLI and make sure `codex` is on your `PATH`.
- **Codex authentication missing.** Run `codex` and sign in with ChatGPT.
- **Review timed out.** Retry with `--depth shallow`, or raise `timeout` in `.diffowl.yml`.
- **Local review listener could not start.** DiffOwl listens on `127.0.0.1` to show that a review is running. Allow local listeners in your sandbox, or run the review outside it.
- **Hook review failed.** Run the retry command that the next foreground DiffOwl command prints, or read `.diffowl/hook.log`.
- **Agent did not load `diffowl-resolve`.** Run `npx skills list` to confirm that the skill is installed, then restart or reload the agent.
