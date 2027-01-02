# Changelog

All notable changes to DiffOwl are documented here using the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format. Before 1.0,
minor versions mark product milestones and patch versions are release-train
increments that may include backward-compatible features and fixes.

## [Unreleased]

### Added

- `diffowl findings show` accepts `--review <review-id>` to inspect the exact observation
  from a review. `latest:N` uses the selected `HEAD` review's observation, and text output
  includes its review ID.
- `diffowl review --format json` now reports what a review ran with in
  `review.execution.evidence`, so you can tell whether two reviews are comparable. Codex
  reviews record the Codex and adapter versions, a hash of the prompt, the review policy
  hash, the number of attempts and which one was accepted, and token usage. Failed,
  cancelled, and timed-out reviews keep what was observed before they ended. Other backends
  record only the policy hash so far. Unknown facts are `null`. The execution's
  `schema_version` is now 6. See [Comparing two reviews](docs/reference.md#comparing-two-reviews).
- `diffowl readiness` now identifies the failed execution, abandoned runner, missing
  publication, or failed hook queue item behind `inspect-failure`. It includes the
  target, outcome, time, and last known phase when available.
- Automatic reviewer selection can now tell which model is writing in Antigravity, Cursor and
  OpenCode 1 and 2. Run `diffowl agent-hook install --client antigravity`, `cursor` or
  `opencode` in a repository to turn it on. See [Author hooks](docs/reference.md#author-hooks).
- Automatic reviewer selection recognizes the GLM, Qwen and MiniMax model families, so those
  reviewers count as independent of other families.
- The pull request comment from `diffowl publish` now names the backend and model that
  reviewed the branch, and the commits that no current review covers.

### Deprecated

- OpenCode 1 support is deprecated, and an upcoming release will remove it. Reviews on
  OpenCode 1 still work, but reviews, `diffowl backend`, and `diffowl server status` now ask
  you to [upgrade to OpenCode 2](docs/how-to.md#upgrade-from-opencode-1). The setup guide
  installs OpenCode 2.

### Changed

- `diffowl readiness` no longer asks for a new branch review after a reword, squash,
  clean rebase, or base move when the branch still makes exactly the change that was
  reviewed. Unanswered findings and failed or unfinished reviews of the replaced commits
  still block, or call for a new review when DiffOwl cannot tell whether they apply. The
  output names the commits that the review read, in
  `coverage.replayed_from` in JSON, and says when it did not read newer base code.
  Checking a review against a moved base needs Git 2.40 or later. See the
  [readiness contract](docs/readiness-contract.md#reviews-that-survive-a-rewrite-or-a-base-move).
- The `cursor` backend is now called Grok Build, and you type it as `grok-build`: in
  `--backend`, `diffowl backend`, reviewer lists such as `grok-build:grok`, and the
  `diffowl grok-build` commands. The name `cursor` still works in all of them, and your saved
  preferences and reviews need no change. JSON output still reports the backend as `cursor`.
- Grok Build accepts unique model aliases and reasoning options from your account. Run
  `diffowl grok-build models` to see them.
- DiffOwl 0.7.0 and older cannot check readiness in a repository once this version has run a
  review there. `diffowl readiness` fails with `invalid telemetry JSON`. Their reviews and
  findings commands also fail while a review from this version is running, or after one
  crashes, until this version runs another review.
  Update every DiffOwl install and hook that uses the same checkout.
- The instructions that `diffowl init` adds to `AGENTS.md` now ask agents to tell you the
  readiness result in one sentence instead of pasting its JSON. They still attach the JSON for
  another agent or a tool. To update instructions you already have, run `diffowl init` again
  and answer yes to the `AGENTS.md` prompt.

### Fixed

- OpenCode 2 reviews that run longer than five minutes no longer fail with `fetch failed`. They
  now run until the configured `timeout`, as on OpenCode 1. Only a `timeout` above 300 seconds
  was affected.
- When an OpenCode 2 review times out, the message now says how long ago the model was last
  active. It used to say that no provider activity was observed, even while the model was
  responding. `review --format json` also reports real provider timings and validation counts for
  OpenCode 2 instead of zeros.
- Antigravity reviews on macOS no longer fail with "cannot safely load global customization" when
  you have `agy` hooks, MCP servers, plugins, rules, or skills. As on Windows, each review gets an
  empty profile, so your customizations stay out and you stay signed in. Linux still needs a
  [clean profile](docs/how-to.md#antigravity).
- A review of staged changes no longer fails with "Repository changed during" the review because
  another DiffOwl process wrote a hook log, server record, or other local file in `.diffowl/`.
- Grok Build file tools now read the Git snapshot under review. Unstaged edits can no
  longer hide a bug in a staged change. Shallow reviews disable file tools.
- Reviews now report incomplete input and its cause in diagnostics, and their text output
  names the reviewed scope and actionable finding count. Deferred and dismissed findings are
  counted separately.
- DiffOwl now keeps `.diffowl/` out of Git without an ignore rule in your project. It adds a
  `.gitignore` inside the directory and leaves one that is already there unchanged. Run
  `diffowl hook install` again so that an installed hook does the same.
- The hook of a repository without `.diffowl.yml` no longer writes its log to a parent folder that
  has one. Run `diffowl hook install` again to update an installed hook.
- A review that cannot open its local listener, as in some sandboxes, now names the address and
  the cause instead of suggesting that you check the reviewer's setup.

## [0.7.0] - 2026-12-25

DiffOwl can now show its review on your GitHub pull request and keep it current. It also supports
OpenCode 2 and Antigravity, reviews test files by default, and gives the reviewer
more context in every language.

**Upgrade notes:**

- The review policy version moves from 5 to 17. Review coverage recorded by 0.6.0 no
  longer establishes readiness, so run one full branch review
  (`diffowl review --base <ref>`) on each open branch after upgrading.
- Update every DiffOwl install and hook that uses the same checkout. An older DiffOwl
  that shares a database with this version reports `review-failed` for the new version's
  reviews, and it no longer sees your saved backend, model, and reviewer choices.
- If you use the Git hook, run `diffowl hook install` once in each repository. The
  installed script changed, and `diffowl hook status` reports the old one as stale.
- Scripts can no longer read `report_path` or new files in `.diffowl/reviews/`. See
  Changed below.
- Agents and scripts that pass `--actor user` to `diffowl findings` commands need
  `--actor agent`. See Changed below.
- OpenCode reviews now need OpenCode 1.3.0 or later, and `lsof` on macOS and Linux.

### Added

- `diffowl publish` posts what DiffOwl reviewed on a branch, and how many findings were
  fixed, dismissed, or left open, to its GitHub pull request. It is one comment that
  updates in place, through your own `gh` login. `--include-findings` describes the
  findings that are not fixed, with the reasons for dismissing them. On a public
  repository, a person must confirm before it posts a finding verified as pre-existing.
  Preview with `--dry-run`. Set `publish.attribution: false` to drop the DiffOwl link.
- `diffowl publish auto on` keeps that comment current without running `diffowl publish`
  again. DiffOwl updates it in the background after a review, a finding change, or a push,
  and posts the first comment on pull requests you opened. The choice is personal and off by
  default. An update never starts a review or blocks a commit or push.
- `diffowl publish include-findings on` describes unfixed findings every time, as
  `--include-findings` does for one run.
- The `opencode` backend works with OpenCode 2 as well as OpenCode 1, with no config
  change. For both versions, DiffOwl now checks that each new connection reaches a
  server running under your account before it sends review data. Launchers that hand the
  server to a separate process need an upgrade.
- The new `antigravity` backend runs reviews through Google's `agy` CLI on macOS, Linux,
  and Windows, with your existing sign-in. Your own `agy` hooks, plugins, MCP servers, rules,
  and skills stay out of reviews. On Windows this needs no setup. On macOS and Linux, a review
  does not start if DiffOwl finds any, including any in `~/.agents/skills`. Select it with
  `diffowl backend antigravity`, or add an entry such as `antigravity:gemini-neon-high` to
  `diffowl reviewers`. See the [setup guide](docs/how-to.md#antigravity).
- Short model names, such as `codex:luna` or `openai/luna` in OpenCode, follow the newest
  stable release of that model, unless your provider already offers a model under that
  exact name. Full IDs, such as `gpt-6-luna`, stay pinned. If a name has no unique match,
  the review stops and asks for an explicit ID.
- At the default depth, the reviewer now gets nearby code, related tests, and build
  settings from the same Git snapshot in any language. Python, Go, Rust, and Java changes
  also list their changed declarations and imports, as TypeScript and JavaScript do.
- `diffowl findings verify-pre-existing` records that a finding also fails on the merge
  base and is tracked in a separate issue. The finding then stops blocking `ready` for that
  exact snapshot and keeps its status and history. Regressed findings still block.

### Changed

- Commands start with about a third less CPU work. The npm package now includes its small
  dependencies in its own files instead of installing them separately. Their licenses are in
  `dist/THIRD_PARTY_LICENSES.txt`.
- DiffOwl reviews `.test` and `.spec` files by default. It used to skip them, so a
  change that only weakened tests could pass `diffowl readiness` unread. Projects
  whose `.diffowl.yml` still has the generated `exclude` list get the new default and
  a notice. If you edited that list, remove `**/*.test.*` and `**/*.spec.*` yourself.
  Reviews now include more code, including test snapshots. To keep skipping tests,
  exclude `**/*.{test,spec}.*`.
  A snapshot over 512 KiB, or a large one marked `-diff`, now blocks `ready`. Exclude
  it, or set its `diff` attribute if Git hides the change.
- Your backend, model, reasoning, and reviewer choices now share one file,
  `.git/diffowl/preferences.yml`. The first command that needs them moves
  `.diffowl/preferences.yml` and `.git/diffowl/reviewers.yml` there. Older DiffOwl
  versions do not read the new file, so update every install and hook that uses the
  repository. Projects in subfolders of one repository now share these choices. If they
  used different ones, DiffOwl keeps those of the first project you run it in.
- DiffOwl no longer writes a Markdown report for each review. Text output now prints the
  summary, numbered findings with their IDs and full text, notes about files outside the change, and
  diagnostics. Hook reviews write the same text to `.diffowl/hook.log`. Existing files in
  `.diffowl/reviews/` stay in place, and DiffOwl does not read them.
- The review JSON no longer has `report_path`, and its `schema_version` is now 10. Use
  `review.id` to identify a review.
- When your file filters exclude every changed file, DiffOwl records a skipped review and
  does not start a reviewer. Readiness accepts it for that exact committed change.
- `diffowl findings fix` refuses to mark a finding fixed when the checked-out commit has
  exactly the same files as a commit where a review reported it. Commit the fix first, or
  dismiss the finding if it is wrong. Name the finding by its `fnd_` ID, because `latest:N`
  stops working once you commit the fix.
- Only an interactive terminal can record a decision about a finding as yours. Without
  `--actor`, `diffowl findings` commands used to record `user` for everyone, so agents that
  left it out looked like you. They now record `agent` outside a terminal, and `--actor user`
  fails there.
- Every decision about a finding records the full ID of the commit it was made on.
  `diffowl findings fix --commit` now stores the full commit ID instead of the text you
  typed, and fails if the commit does not exist.
- `diffowl readiness` starts fewer Git processes, so it answers sooner.

### Fixed

- In repositories without `.diffowl.yml`, `diffowl review` now uses the defaults
  without writing an untracked file that blocks `diffowl readiness`. Running
  `diffowl init` or completing interactive first-time setup still creates the file.
- When a review reports several findings on the same quoted code, DiffOwl keeps the most
  severe one. It used to keep the first, so a note could hide an error and the branch
  could reach `ready`.
- `diffowl findings show|fix|dismiss|defer|reopen ""` reports a blank ID. When the project
  had one finding, it used to act on that finding.
- The reviewer in an OpenCode 1 review can no longer use your MCP servers and plugins, or read
  the resources those servers publish. `shallow` reviews get no tools. This needs
  OpenCode 1.3.0 or later. DiffOwl asks you to upgrade older versions before it reviews, and
  `diffowl backend` and `diffowl server status` warn about them.
- Claude and Cursor reviews are no longer discarded when the final check for repository
  changes takes longer than five seconds, which could happen in a large repository. The check
  can now use the time left in the review's `timeout`. Cursor and Antigravity reviews that
  finish just before the `timeout` are also kept.
- `diffowl hook install` no longer breaks a post-commit hook written in another language, such
  as Python, or a compiled one. It stops and tells you to run `diffowl hook-run` from that
  hook. In a shell hook that ends with `exit` or `exec`, reviews now start before that line.
  They never started before. `diffowl hook status` reports hooks already affected by either
  problem. It also asks you to run `diffowl hook install` once, because the installed script
  changed.
- Two DiffOwl commands that start together no longer fail with `table … already exists` or
  `database is locked` while creating or upgrading the findings database.
- `diffowl readiness` no longer drops an unresolved finding when you amend, rebase, or squash
  the commit it was reported on. If the next review missed the defect, the branch could
  report `ready` with the flagged code still in it. The finding now blocks until you resolve
  it or the rewrite removes or edits the flagged code. The output names the replaced commit.
- Cancelling a commit or branch review while its temporary checkout is being created no
  longer leaves a locked entry in `git worktree list`.
- Checking out a branch that contains `.diffowl/preferences.yml` no longer replaces your
  saved backend and model, or deletes them when you switch back. DiffOwl ignores that file
  when Git tracks it. If you committed yours on purpose, choose your backend and model again.
- Commands run in a repository or worktree that has no `.diffowl.yml` no longer use
  one from a folder above it. In a worktree nested inside another checkout, `review`,
  `readiness`, and `agent-hook install` acted on that other checkout. They now act on
  the worktree, with the default policy if it has no config. Findings are still shared
  between linked worktrees. Without a config, commands run from a subfolder, including
  `init`, now use the repository root instead of that subfolder. If you chose a backend
  or model from such a subfolder, choose it again.
- A branch that adds or changes a binary file, such as an image, can now reach `ready`.
  The review lists binary files whose raw contents were not reviewed. Text that DiffOwl
  can't read and formats that can run, such as `.wasm`, still block.
- `diffowl readiness` no longer reports `incomplete-coverage` or `incompatible-policy`
  when verified branch coverage already includes a commit whose own review finished
  later with unverified input or under another policy, as a hook review can after a
  rebase. That review's findings still block.
- On Windows, `diffowl server stop` now finds the server when `netstat` prints
  connection states in another language.
- Hooks installed with Homebrew's Node or DiffOwl now keep working after `brew upgrade`.
  The Claude Code session hook stored a versioned path that the upgrade removed, and then
  failed at every session start. Run `diffowl agent-hook install --client claude` once in
  each repository to update an existing hook. Git hooks installed this way already fell
  back to the `diffowl` command. `diffowl hook status` reports them as stale until you
  rerun `diffowl hook install`.
- `diffowl model` no longer warns that it could not verify a Codex model when Codex is
  slow to start, as it can be on its first launch after an update. The check now waits up
  to 15 seconds instead of 2.5.
- `diffowl readiness` no longer reports `ready` when Git's diff hid all or part
  of a change to a text file, as a `-diff` attribute or a textconv driver can. Set the file's
  `diff` attribute or exclude it.
- Terminal output and JSON output now name each changed file whose
  contents or changes DiffOwl could not show the reviewer, with the reason.
- Codex reviews are kept when Codex returns a valid report but then shuts down slowly
  or with an error. The review output notes how Codex ended. DiffOwl previously discarded
  the finished review and recorded it as failed.
- On Windows, a completed Codex review is no longer sometimes discarded with "Codex App
  Server did not close cleanly". This happened when Windows gave the process ID of the
  exited Codex to another program.
- On macOS, stopping a Cursor review no longer sometimes reports that its worker could not be
  stopped when it had already exited.
- On macOS, a Claude review that failed because the CLI left processes running could
  report `kill EPERM` instead. It now says that descendants were left running.
- A Claude review is now rejected when the CLI exits but leaves a process holding its
  error output open. DiffOwl stopped that process but accepted the review.
- Reviews on Windows no longer fail at random with `index file open failed: Permission denied`.
  To detect files changed during a review, DiffOwl ran several Git commands at once, and one
  could replace the Git index while another was opening it.
- Files with spaces in their paths are now reviewed under their real path. Their findings
  used to be dropped, and `diffowl readiness` could not reach `ready`. Renames of these
  files now reach the reviewer with the full patch.
- An OpenCode review that retries after malformed output no longer accepts a late reply to
  the earlier prompt.
- OpenCode request errors, such as HTTP 400 or 503, now end the review with that error.
- Two findings in one review are no longer merged into one when a colon in a file name or
  title made them look the same.

## [0.6.0] - 2026-12-14

DiffOwl can now switch reviewers as you move between Codex and Claude Code.
Set the pair once per clone. Linked worktrees share the selection.

**Before upgrading**, remove any `diffowl findings duplicates` calls from scripts.
Existing dismissals, deferrals, and event history are preserved. If a Git hook
points to an older CLI, run `diffowl hook install` with the updated build.

### Added

- `diffowl reviewers codex:gpt-6.2-astra claude:opus` lets Opus review Codex work
  and Astra review Claude Code work. Hooks remember the author of each queued
  commit across retries. Use `diffowl review --author opus` outside the client.
  Preview the selection with `diffowl reviewers` or return to manual selection
  with `diffowl reviewers --reset`.
- Readiness now lists the finding IDs that block handoff, including deferred
  findings omitted from the default list. The JSON output adds `blocking_findings`.

### Changed

- Removed the unused checker input and output contract. Review behavior and
  stored reviewer roles are unchanged.
- Commit and branch reviews now run the reviewer in a disposable detached
  worktree of the reviewed commit instead of the checkout the review was started
  from. Files Git does not track, such as installed dependencies, and submodule
  contents are not available to the reviewer there. Staged reviews still run in place.

### Fixed

- Post-commit hook reviews no longer fail with
  `Repository changed during review`, or complete without verified coverage,
  because the author kept editing or committing while the review ran.
- A historical commit can be reviewed with verified coverage from the handoff
  checkout; a hand-built linked worktree at that commit is no longer needed.
- Queued hook reviews no longer inherit the committing Git process's index
  binding or the hook worker's lock from the environment.
- An OpenCode server started by a review no longer inherits Git repository or
  index bindings from the process that started it.

### Removed

- Reviews no longer suggest possible duplicates. The `diffowl findings duplicates`
  commands are gone. Reviews still recognize exact matches by file and evidence.

## [0.5.5] - 2026-12-02

Large changes and merge commits now review reliably, and readiness flags a
branch that loosens its own review policy.

**Upgrade note:** the review policy version moves from 2 to 5. Review coverage
recorded by 0.5.4 no longer establishes readiness, so run one full branch review
(`diffowl review --base <ref>`) on each open branch after upgrading.

### Added

- `diffowl readiness` now compares the branch's review policy with the policy at the
  merge base, where the branch split from its base. Policy edits made only on the base
  branch are not flagged. A branch that changes it reports `policy-changed-on-branch` until a
  person runs `diffowl policy accept` in a terminal. The JSON adds a `policy_change`
  field; `schema_version` stays 1.
- `.diffowl.yml` `focus` lists risk areas, such as `security` or `accessibility`,
  for the reviewer to examine first without narrowing the review.
- `rules` entries can be scoped to path globs and are sent only when a reviewed
  file matches. `diffowl eval --focus` measures a focus against a baseline.

### Changed

- Reviews send the complete changed diff instead of cutting it at 80,000
  characters. Supplemental context (related tests, full-file copies, symbol and
  reference excerpts) is trimmed to fit the provider's input limit, and each
  omission is recorded in the review. A diff too large to send fails before any
  provider call, with an error that says to review a smaller change.
- A merge commit's review covers only what the merge introduced: conflict
  resolutions and edits neither parent made. Readiness needs no review for a
  clean merge of the base branch, and a review of the merge commit when it
  resolved conflicts. A clean merge can still combine changes that break
  together without a textual conflict; tests and type checks remain the guard
  for that.
- The managed agent instructions report the finding-blocker total
  (`open + regressed + deferred + untracked`) separately from dirty-worktree and
  operational blockers.

### Fixed

- Large reviews no longer fail with `App Server request failed.` on the Codex
  backend. App Server errors now report their method, code, and message.
- `diffowl findings show|fix|dismiss|defer|reopen latest:N` acts on the finding the
  newest report for the current commit shows as "Finding N", or points to its
  `fnd_` ID. Before, it could act on a different finding, which could mark the wrong
  finding fixed and produce a false ready.
- `diffowl findings reopen` accepts deferred findings and moves them to `open`.
  Before, a deferred finding could not be cleared without editing the database.
- Interactive OpenCode model selection stops the server it started when the
  model query fails or finds no connected providers, instead of leaving it running.
- On Windows, stopping or replacing the OpenCode server matches its listening
  port exactly, so a request for port 4096 no longer selects a process on 40960
  or 14096.
- `diffowl readiness` explains that it needs a writable temporary directory when a
  read-only sandbox blocks its database snapshot, instead of failing with a bare
  `ENOTDIR` or `EACCES`.

- Reviews no longer discard problems the reviewer reports in files the change did
  not edit, such as stale docs or agent guidance. The report lists them under
  `Outside Changed Files` and the JSON in `outside_changed_file_candidates`, both
  without `--verbose`. They remain informational and do not block readiness. The
  review JSON `schema_version` is now 9.
- The Claude Code backend now authenticates in Claude Code cloud sessions, which
  previously failed with `Not logged in` because the adapter dropped the session's
  authentication variables.
- Reviews now read Git's own patch output when `diff.external`, `GIT_EXTERNAL_DIFF`, or
  `color.ui=always` is set. Before, DiffOwl found no changed files: branch and staged reviews
  reported nothing to review, and commit reviews dropped every finding.
- Writes to `.diffowl/state.db` take the write lock when their transaction begins. Before, two
  processes sharing the database, such as hook reviews in linked worktrees, could fail with
  `database is locked` after a finished review instead of waiting for the other writer.

## [0.5.4] - 2026-10-19

DiffOwl's Husky hook now reviews commits in linked worktrees that never ran
`diffowl hook install`.

### Fixed

- Husky bridges in linked worktrees without their own launcher now run the
  launcher installed in the main checkout instead of skipping the review.
  Reinstall and commit the updated `.husky/post-commit` bridge.

## [0.5.3] - 2026-10-16

DiffOwl adds Claude Code and Cursor review backends, plus a readiness check that
helps coding agents verify branch coverage before handoff.

### Added

- Native Claude Code and Cursor review backends with independent model and
  reasoning preferences, existing CLI authentication, structured output,
  restricted tool policies, and durable execution metadata.
- `diffowl readiness --base [ref]` checks committed branch review coverage and
  finding dispositions. JSON output includes exact commits, coverage evidence,
  and the next required handoff step.
- Shared agent handoff instructions in the managed block offered by `diffowl init`.
- A local verification controller and skills for reproducible CLI and provider
  checks with evidence receipts.

### Changed

- State schema 8 records review coverage evidence. Upgrades preserve existing
  findings and dispositions; older reviews without coverage evidence cannot
  establish readiness.
- Unreferenced failed, cancelled, and timed-out execution history is limited to
  14 days and 200 attempts by default. Either retention limit can be disabled
  independently with `0`; completed reviews and their findings are preserved.
- Internal checker contracts define immutable claim-verification inputs and
  outcomes. Checker execution is not yet part of production reviews.

### Fixed

- First-run reviews honor explicit backend and model selections without prompting.
  Noninteractive OpenCode setup checks for a terminal before contacting or
  starting a server.
- Codex warns when the selected model is unavailable without changing the choice.
- Branch reviews retain larger diffs within the configured context budget.
- Automated verification rejects stale source, binary, and controller evidence.
- Finding paths reject Windows drive-relative paths.
- Husky hook installation now keeps machine-specific Node and DiffOwl paths in
  worktree-local Git state. The tracked `.husky/post-commit` contains only a
  portable bridge and remains unchanged across local reinstalls and runtime
  upgrades.

## [0.5.2] - 2026-09-02

### Added

- Codex review executions now retain versioned phase, provider-activity, queue,
  retry, and timing telemetry for completed and unsuccessful attempts. Timeout
  diagnostics identify the active phase and whether provider work was active.

### Changed

- Native Codex reviews focus exploration on changed behavior and disable
  unrelated web, browser, plugin, and agent capabilities. An explicit `max`
  reasoning selection now warns when the review timeout is five minutes or less
  without changing the selected model, effort, or deadline.
- State schema 7 now records migration identity. Databases written by unreleased
  schema 7 through 10 development builds must move `.diffowl/state.db` aside
  before upgrading. Backend names are now validated by the application instead
  of a SQLite `CHECK`, so adding a backend no longer requires a table rebuild.

### Fixed

- Explicit commit reviews now compare a commit with its first parent, including
  merge commits, instead of using a combined merge diff that could omit source
  changes.
- Post-commit workers review new commits before retrying older failures. Hook
  status now distinguishes first attempts, retries, and live work, and stale
  worker state no longer appears active forever.
- The Codex handshake timeout fixture now stalls only at `thread/start`, so host
  load cannot make the test time out during initialization instead.

## [0.5.1] - 2026-08-27

### Added

- `diffowl reasoning [variant]` saves a backend-native reasoning choice for the
  current model. `diffowl reasoning --reset` restores the backend default, and
  `diffowl review --reasoning <variant>` overrides it for one review. DiffOwl
  warns when the selected model does not advertise the requested variant.
- Review attempts now retain durable records for completed, cancelled,
  timed-out, and failed runs. Each attempt records the exact diff and rendered
  context it used without creating a completed review or findings for an
  unsuccessful run.

### Changed

- Reasoning preferences are now stored per backend model in
  the gitignored `.diffowl/preferences.yml` instead of committed project config.
  Existing project-level values still load and include migration guidance.
- Review JSON is now schema version 6. It includes review-operation and context
  identity, and `review.reasoning` is `null` when the backend chooses its default.

### Fixed

- State database upgrades now repair stale schema-v5 triggers and table layouts
  that could reject a valid completed review after the model had returned it.
- DiffOwl now rejects state databases with missing migration-history entries
  instead of attempting later migrations out of order.

## [0.5.0] - 2026-08-22

The **Dual-backend Reviews** release. DiffOwl can now review through OpenCode or
the locally installed Codex CLI while keeping one backend-neutral review,
findings, and provenance model.

### Added

- A native Codex review backend that uses the signed-in Codex CLI and App Server.
  It runs with denied approvals, a read-only sandbox, no network access, stripped
  API credentials, and repository mutation checks before and after each review.
- `diffowl backend` selects OpenCode or Codex locally. Each backend keeps its own
  model preference, and `diffowl review --backend <backend> --model <model>` can
  override both values for one run. OpenCode remains the default for existing
  installations and legacy preference files.
- Possible-duplicate finding suggestions. `diffowl findings duplicates` can list,
  inspect, confirm, or reject conservative same-file matches. A suggestion never
  suppresses a finding, and status is inherited only after explicit confirmation.
- Durable execution provenance for completed reviews, including the backend,
  requested and effective model, preference source, reviewer role, effort, and
  session identity.
- Immutable review input identity. Branch reviews record the resolved base tip,
  merge-base, reviewed head, and diff hash; commit and staged reviews record the
  immutable facts available for those target types.
- `diffowl init` prompts whether to add a managed DiffOwl section to `AGENTS.md`,
  install the Claude Code session-start findings hook, and install the post-commit
  hook.

### Changed

- Review JSON is now schema version 5. It reports the selected backend, requested
  and effective model, preference source, completed execution provenance, and the
  immutable target identity. Consumers must negotiate `schema_version` rather
  than assuming an earlier document shape.
- TypeScript reviews resolve exact relative import and export references from a
  gitignored module index instead of `git grep`. Cold index fills batch Git object
  reads into one process and stop after a bounded deadline with a diagnostic.
- Review context analyzes the full changed file for symbols before truncating the
  rendered excerpt. JavaScript-family files now use the same AST analysis as
  TypeScript files.
- Backend-neutral review contracts, document validation, retries, execution, and
  persistence are shared by OpenCode and Codex. Backend adapters now own only
  runtime and transport behavior.

### Fixed

- OpenCode streaming now preserves distinct text parts and accepts reconciled
  snapshots whose content changed without changing length.
- Cold TypeScript import-index construction no longer starts two Git processes per
  uncached module. A measured 100-module workload dropped from 211 Git processes
  to 12 and from about 1.6 seconds to 123 milliseconds.
- Hook log retention trims on UTF-8 boundaries and replaces files atomically.
  Post-commit hook spawn and worker failures are also written to durable status
  instead of disappearing after the detached launch.

### Removed

- `diffowl chat` and its OpenCode session-reopening path. Inspect durable findings with
  `diffowl findings show`, record their disposition with the finding lifecycle commands,
  and run a new review when new model analysis is needed.

### Internal

- Adopted the anti-slop Oxlint policy, removed its full legacy warning budget, and
  set the lint ceiling to zero so every new warning fails CI.
- Promoted the Codex App Server adapter from an experiment into the production
  review runtime, with protocol compatibility checks, bounded teardown, and shared
  structured-output validation.

## [0.4.0] - 2026-08-14

The **Reliable Review Automation** release. DiffOwl now carries findings across
reviews more reliably, repairs malformed review output in-session, and can gate
pre-PR workflows on unresolved findings.

### Added

- Aggregate `diffowl findings summary` output for findings reachable from the
  current checkout. Staged summaries include only findings whose reviewed diff
  still matches; `--format json` provides machine-readable output and `--all`
  includes findings outside the reachable history.
- Opt-in review gate: `--fail-on-findings` or `gate.fail_on_findings` exits 1
  when unsuppressed error or warning findings remain.

### Changed

- Finding identity is now file plus quoted evidence. Findings without quoted
  evidence remain visible but are untracked and cannot be dismissed, deferred,
  or merged.
- Review JSON is now schema version 2, with null `id` and `fingerprint` values
  for untracked findings and `classification: "untracked"`.
- Invalid or missing-marker review documents are repaired in the same session;
  after three total attempts, DiffOwl throws instead of silently dropping
  findings.
- Reports are stored as uniquely timestamped files. `latest` and `latest.md`
  resolve to the newest report instead of relying on a mutable `latest.md` copy.

### Fixed

- Untracked findings now appear in JSON and participate in review status and
  gate decisions.
- Completed JSON reviews wait for stdout to flush before exiting, preventing
  truncated output when a gate fails.
- `FINAL_REVIEW_JSON` is recognized only as a standalone line, so marker text
  inside JSON content cannot corrupt document extraction.
- Findings summaries are fail-silent and time-bounded; session-start logs are
  capped so Git, SQLite, or slow diff-driver failures cannot break startup.
- Claude settings reconciliation now removes duplicate DiffOwl entries and
  writes `.claude/settings.json` atomically.

### Experimental

- Opt-in Claude Code SessionStart integration via
  `diffowl agent-hook install --client claude` surfaces aggregate findings
  summaries on startup and resume. This is an install-only preview; check and
  uninstall commands are not yet available.

## [0.3.3] - 2026-07-15

The **Branch Review** release. DiffOwl can now review everything a branch
adds — the same diff a pull request shows — instead of one commit at a time.

### Added

- **Branch review: `diffowl review --base [ref]`.** Reviews the committed
  changes since the merge base with the given ref (three-dot semantics).
  Omit the ref to auto-detect the default branch. Reviews committed `HEAD`
  only, so results are reproducible; `--staged` remains the pre-commit
  surface. This is the natural pre-PR review for agent-driven workflows,
  where a session produces many commits and the unit that matters is the
  branch delta.
- **`diffowl findings list --format json`** for scripts and agents.

### Changed

- **`info` findings are now advisory.** A review whose only findings are
  `info`-severity reports status `Advisory` (JSON: `"advisory"`) instead of
  `Open`. Only `error` and `warning` findings open a review. Info findings
  still receive durable ids and appear in `diffowl findings`.
- **Model selection is developer-local.** The active model now lives in
  local state rather than the shared `.diffowl.yml`, so teammates (and
  worktrees) can use different models without dirtying the committed config.
  Explicit config values are validated (empty models rejected).

### Fixed

- `latest.md` is written atomically, eliminating corruption when reviews
  from linked worktrees finish concurrently; temp files are cleaned up if
  the rename fails.
- Shared state-root lookups are hardened and retried, fixing crashes on
  partial git failures.
- Review snapshots persist their commit identity correctly.

### Internal

- Review pipeline extracted from the CLI into `src/review/run.ts`
  (plan 018): skip paths, happy path, rendering, and timing ownership now
  live behind one callable pipeline — groundwork for MCP and CI surfaces.
- Eval: corpus expectation contract enforced by a conformance test
  (plan 027); first post-contract live baseline captured
  (`eval/baselines/v3`, deepseek-v4-flash); gates documented as opt-in
  comparison tooling, not run verdicts.
- Retired the legacy `dogfood:0.3` manual release-gate script and checklist now
  that durable-finding coverage lives in deterministic tests and the eval
  corpus.

## [0.3.2] - 2026-07-07

The **Measured Review Quality** release. DiffOwl now measures its own review
precision and recall against a labeled corpus, so quality changes are made on
evidence instead of intuition. The first user-visible result is a less biased
reviewer prompt; the measurement machinery itself is internal tooling.

### Changed

- **Reviews are less biased toward CLI-specific concerns.** The reviewer prompt
  was over-weighting command-line-tool patterns; findings are now more evenly
  relevant across project types (web apps, libraries, services), not just CLIs.
- **Durable finding state is now shared across linked git worktrees.** Reviews
  and the findings backlog anchor to your repository's primary checkout, so all
  linked worktrees see one backlog instead of fragmented per-worktree state.
  Checkout-scoped runtime files (hook status, hook log, `server.pid`) stay local
  to each checkout.

### Fixed

- **Corrected the default model name** written and documented in configuration
  from `opencode-go/big-pickle` to `opencode/big-pickle`. The previous value did
  not resolve against OpenCode, so fresh setups using the default failed to run
  reviews until the model was changed manually.
- **OpenCode server startup is more robust.** DiffOwl now guards against starting
  on an already-occupied port and tolerates an unhealthy listener that disappears
  mid-startup, instead of failing the review.
- **Usage and cost data is preserved on the review result**, so per-review model
  usage is reported reliably.

### Internal

- Added a replayable **evaluation harness** (internal `diffowl eval`) that scores
  reviews for precision, recall, repeated false positives, latency, and cost
  against a 14-case labeled corpus of bug-introducing and clean changes, with
  cross-run baseline comparison and regression gates. The first live baseline is
  captured and committed. This is internal tooling per the roadmap and is not yet
  a supported public command; it exists so future prompt and context changes can
  be validated before shipping.
- Cross-platform (Windows) test stabilization, platform-independent corpus
  hashing, typecheck heap headroom, and dogfood setup hardening.

## [0.3.1]

See the Git history and release notes for versions at and before `v0.3.1`.

[0.7.0]: https://github.com/gutierrezje/diffowl/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/gutierrezje/diffowl/compare/v0.5.5...v0.6.0
[0.5.5]: https://github.com/gutierrezje/diffowl/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/gutierrezje/diffowl/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/gutierrezje/diffowl/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/gutierrezje/diffowl/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/gutierrezje/diffowl/compare/156e20d...v0.5.1
[0.5.0]: https://github.com/gutierrezje/diffowl/compare/v0.4.0...156e20d
[0.4.0]: https://github.com/gutierrezje/diffowl/compare/v0.3.3...v0.4.0
[0.3.3]: https://github.com/gutierrezje/diffowl/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/gutierrezje/diffowl/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/gutierrezje/diffowl/releases/tag/v0.3.1
