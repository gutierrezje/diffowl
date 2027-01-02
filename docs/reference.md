# DiffOwl reference

This page lists DiffOwl's commands, review options, finding states, configuration, and files. For step-by-step tasks, see the [how-to guides](how-to.md). Run `diffowl <command> --help` for the options of any command.

## Commands

| Command                 | Purpose                                                               |
| ----------------------- | --------------------------------------------------------------------- |
| `diffowl init`          | Configure DiffOwl in the current repository                           |
| `diffowl review`        | Run a review. The default command when none is given                  |
| `diffowl readiness`     | Check branch review coverage and findings without changes             |
| `diffowl policy accept` | Acknowledge a review policy change made on the branch (terminal only) |
| `diffowl publish`       | Post branch readiness to a GitHub pull request as one comment         |
| `diffowl findings`      | Inspect and update durable findings                                   |
| `diffowl reviewers`     | Configure or preview automatic reviewer selection                     |
| `diffowl backend`       | View or change the local review backend                               |
| `diffowl model`         | View or change the model for the selected backend                     |
| `diffowl reasoning`     | View or change reasoning for the selected model                       |
| `diffowl grok-build`    | Sign in to Grok Build and list models and reasoning options           |
| `diffowl hook`          | Manage the post-commit hook                                           |
| `diffowl agent-hook`    | Manage agent client hooks                                             |
| `diffowl server`        | Manage the local OpenCode server                                      |

## Review scopes

| Command                         | Diff that DiffOwl reviews                             |
| ------------------------------- | ----------------------------------------------------- |
| `diffowl`                       | The last commit against its first parent              |
| `diffowl review --staged`       | Staged changes against `HEAD`                         |
| `diffowl review --commit <ref>` | One commit against its first parent; see merges below |
| `diffowl review --base`         | The merge base with the default branch through `HEAD` |
| `diffowl review --base <ref>`   | The merge base with `<ref>` through `HEAD`            |

Commit review compares a commit with its first parent. A two-parent merge commit is compared with Git's automatic merge of its parents instead, so the review covers only conflict resolutions and edits no parent made, not the changes the merge brought in. A clean merge has nothing to review. That diff is not the pull-request diff, and it does not check whether the merged sides work together; run your tests and type checks for that.

Branch review matches the committed diff of a pull request. Commit review and branch review do not include staged or unstaged changes.

## Review options

| Option                  | Effect                                                                           |
| ----------------------- | -------------------------------------------------------------------------------- |
| `--staged`              | Review staged changes                                                            |
| `--commit <ref>`        | Review one commit                                                                |
| `--base [ref]`          | Review committed branch changes since the merge base                             |
| `--depth <depth>`       | Context depth: `shallow` or `default`                                            |
| `--author <family>`     | Identify the writer for automatic reviewer selection                             |
| `--model <id>`          | Use this model for one review                                                    |
| `--backend <backend>`   | Use `opencode`, `codex`, `grok-build`, `claude`, or `antigravity` for one review |
| `--reasoning <variant>` | Use this backend-native reasoning variant for one review                         |
| `--format <format>`     | `text` or `json`. JSON output is a versioned document                            |
| `--fail-on-findings`    | Exit with code 1 when actionable findings remain                                 |
| `--verbose`             | Include suppressed findings and extra review details                             |

`--model`, `--backend`, and `--reasoning` do not change saved preferences.

## Review context

DiffOwl reads each changed file from the selected Git snapshot. You can review a mix of languages without installing project toolchains. For Python, Go, Rust, Java, JavaScript, and TypeScript, DiffOwl extracts imports and declarations that contain changed lines.

At the default depth, DiffOwl keeps the complete collected diff. For small edits in large files without a matching declaration, it includes up to ten lines on either side of each change. This works with any text format. Overlapping excerpts appear once. When space runs short, lines closest to the changes take priority.

For source files outside the TypeScript import index, DiffOwl also checks nearby code and build definitions in the Git snapshot. For example, a change to `Kernel.h` can bring in the lines that include it in `Kernel.cpp` and the target that builds it in `CMakeLists.txt`. A sibling file can also match on a changed declaration’s name or two distinct compound identifiers from edited lines. These text matches help the reviewer decide where to look. They don’t prove that one file calls another.

DiffOwl checks up to 48 candidates, starting with build files and files that share the changed file’s base name. It skips files over 128 KiB. It includes up to four numbered excerpts of 1,600 characters each. These files follow your `include` and `exclude` rules and leave out unchanged `.test` and `.spec` files. In large directories, some matches can fall outside the search limit.

DiffOwl also looks for related tests at the default depth. For example, it pairs `prices.py` with `tests/test_prices.py`, `balance.go` with `balance_test.go`, and `src/fees.rs` with `tests/fees.rs`. It recognizes Java and Kotlin test trees, Ruby specs, and sibling `.test` and `.spec` files. Your [`exclude` list](#project-configuration) applies to related tests too.

For TypeScript modules, DiffOwl lists callers from relative ES module imports and re-exports. It leaves out unchanged `.test` and `.spec` files so they don’t crowd out production callers. Its index skips `require()`, dynamic imports, and path aliases. The reviewer can use [read-only tools](#backend-tool-policies) to check other callers.

DiffOwl does not review the raw contents of common binary formats, such as images, fonts, and archives, when the first 8,000 bytes contain a NUL byte. The reviewer sees that the file changed, and the review output lists it under **Diagnostics**. A binary file does not prevent [readiness](#readiness). A file in any other format that DiffOwl can't read does, for example UTF-16 text or a text file over 512 KiB. Convert the file to UTF-8, split it, or [exclude it](#project-configuration). Formats that can run, such as `.wasm`, `.exe`, and `.jar`, also prevent readiness, because their code was not reviewed. To accept one, exclude it.

A large text file also prevents readiness when Git's diff hides part of its change, because of a `-diff` attribute or a textconv driver. The review names the file. To show the full change, add a line such as `path/to/file diff` to `.gitattributes` or `.git/info/attributes`, or exclude the file.

`--depth shallow` caps the diff at 12K characters, puts `.test` and `.spec` files last, and skips nearby line excerpts, related files, and import references.

## Comparing two reviews

`diffowl review --format json` reports what a review ran with in `review.execution`. A failed, cancelled, or timed-out review reports it in the top-level `execution` of the error document. That field is missing when the review ended before DiffOwl began recording it, for example while Git was creating the review checkout. DiffOwl also saves it with the review in `.diffowl/state.db`.

Two reviews are comparable when all of these match and none is `null`. A match is strong evidence of the same conditions, not proof:

| Field                              | What it identifies                                                                           |
| ---------------------------------- | -------------------------------------------------------------------------------------------- |
| `input`, `context_manifest_sha256` | The reviewed change and the local context collected for it                                   |
| `backend`, `effective_model`       | The backend and the model it reported                                                        |
| `evidence.runtime_version`         | The version of the backend's CLI or server                                                   |
| `evidence.adapter_version`         | The DiffOwl version that ran the backend                                                     |
| `evidence.prompt_sha256`           | The instructions and prompt sent on the first attempt                                        |
| `evidence.policy_sha256`           | The [review policy](readiness-contract.md), including rules, focus, file patterns, and depth |

Also compare `reasoning_effort`, where `null` means the backend's default. It is the effort you requested. If Codex's model list shows that the model does not support it, DiffOwl uses the model's default. If DiffOwl cannot check the model list, it sends the effort anyway. The review notes both cases in `diagnostics`.

A failed, cancelled, or timed-out review always reports `effective_model` as `null`, even if the backend named a model before the review ended.

The other evidence describes what happened, so a difference does not make two reviews incomparable:

- `evidence.structured_output.attempts` counts how often DiffOwl asked for a review document, and `accepted_attempt` is the one it used. If `attempts` is known and `accepted_attempt` is `null`, no attempt was accepted.
- `evidence.usage` is the token usage the provider reported across every attempt.

In `evidence`, `null` means DiffOwl did not observe the fact. DiffOwl never fills one in from the model you requested. Only Codex reviews record all of this evidence today. The other backends record `policy_sha256` and leave the rest `null`. JSON from DiffOwl 0.7.0 and earlier has no `evidence` at all, and its execution `schema_version` is below 6.

DiffOwl stores hashes, versions, and counts here. It does not store the prompt, credentials, account details, environment values, repository contents, or raw provider responses.

## Findings

### Identity

DiffOwl identifies a finding by its file and the code that the review quotes as evidence. A later review that quotes the same code in the same file matches the existing finding, so the finding keeps its ID and history. A finding without quoted evidence has no durable identity. DiffOwl shows it as untracked, and it cannot receive a disposition.

Finding IDs start with `fnd_`. Commands that take a finding accept the full ID, a unique ID prefix, or `latest:N`. `fix` needs an ID: once you commit a fix, `HEAD` is no longer the commit that `latest:N` reads.

`latest:N` names finding number N in the output of the newest review of your checkout's current `HEAD` commit. Reviews of other commits, including reviews in linked worktrees, do not change it. If two checkouts review the same commit, the newer review wins. It fails with a message when:

- no review exists for `HEAD`, for example after a new commit or for a staged review;
- the number belongs to a finding that quoted no code and has no durable ID, or matches no finding in that review. Findings that `--verbose` lists as suppressed have no number.

In those cases, use the `fnd_` ID printed beside the finding.

`diffowl findings show <fnd_id> --review <review_id>` reads the exact observation from that review. The finding ID and review ID must identify an observation recorded together; a missing pair fails instead of falling back. Without `--review`, an ID shows the newest observation across all reviews. `latest:N` shows the observation from the newest review of the current `HEAD`; do not combine it with `--review`. Status, event history, and occurrence count describe the durable finding across reviews, even when its observation is selected from an older review.

### States

| State       | Meaning                                       | Shown by `diffowl findings` | Blocks readiness                                    |
| ----------- | --------------------------------------------- | --------------------------- | --------------------------------------------------- |
| `open`      | Reported and not yet handled                  | Yes                         | Yes, unless verified pre-existing for this snapshot |
| `regressed` | Marked fixed, then reported again             | Yes                         | Yes                                                 |
| `deferred`  | Postponed with a reason                       | No                          | Yes, unless verified pre-existing for this snapshot |
| `dismissed` | Rejected with a reason                        | No                          | No                                                  |
| `fixed`     | Fixed, with at least one verification command | No                          | No                                                  |

When a review reports a `dismissed` or `deferred` finding again, the finding keeps its state and DiffOwl hides it from the review output. `--verbose` shows it. When a review reports a `fixed` finding again, the finding becomes `regressed`. A review that does not mention a finding does not change its state.

### Outside changed files

The reviewer can report a problem in a file that the change did not edit, such as documentation or agent guidance that the change made stale. DiffOwl does not turn these candidates into findings, so they have no ID or state, do not change the review status, and do not block readiness. DiffOwl still lists them in every review, with or without `--verbose`:

- Text output shows them in full under `Outside Changed Files`.
- The JSON document lists them in `outside_changed_file_candidates`. Each entry has `location`, `content`, `severity`, and `confidence`. `suppressed.outside_changed_files` holds their count.

DiffOwl does not store these notes, so check each one when the review finishes. For a hook review, read them in `.diffowl/hook.log`. If the change left the file wrong, fix it in the same branch.

### Disposition commands

| Command                                                           | Accepts             | Result      |
| ----------------------------------------------------------------- | ------------------- | ----------- |
| `diffowl findings fix <id> --note <text> --verified-by <command>` | `open`, `regressed` | `fixed`     |
| `diffowl findings dismiss <id> --reason <text>`                   | `open`, `regressed` | `dismissed` |
| `diffowl findings defer <id> --reason <text>`                     | `open`, `regressed` | `deferred`  |
| `diffowl findings reopen <id> --reason <text>`                    | `fixed`, `deferred` | `open`      |

A deferred finding blocks readiness unless it has a matching pre-existing
verification. To fix or dismiss it, reopen it first.

`--verified-by` can repeat. Every disposition command prints JSON by default, and records two facts about the decision:

- **Commit.** DiffOwl stores the full ID of the commit at `HEAD` as `commitRef`. If an earlier commit contains the fix, name it with `fix --commit <ref>`.
- **Actor.** `--actor user` means that a person decided, and needs an interactive terminal. `--actor agent` works anywhere. Without `--actor`, DiffOwl records `user` in an interactive terminal and `agent` everywhere else, including when you pipe the output.

`fix` fails if `HEAD`, or the commit you name, has exactly the same files as a commit where a review reported the finding. Commit the fix first, then use the finding ID that the message gives you. If the finding is wrong, dismiss it. DiffOwl cannot check a finding that only a staged review reported, or whose reviewed commit Git has deleted.

### Verify a pre-existing finding

`diffowl findings verify-pre-existing <id> --base <ref> --evidence <path>` records
an operator's attestation for an open or deferred actionable finding. Use the
full finding ID. The checkout must be clean. The command accepts
`--depth default|shallow`, `--actor user|agent` as above, and `--format json|text`.

The operator reproduces the same failure on the merge base and `HEAD`, checks
the expected result, and tracks the issue separately. DiffOwl reads the evidence
file without running commands or fetching the issue. Store the file outside the
checkout to keep it clean. For example, replace the IDs, URL, and observations
in this attestation with actual values.

```json
{
  "finding_id": "fnd_00000000-0000-0000-0000-000000000001",
  "review_id": "rev_00000000-0000-0000-0000-000000000002",
  "issue": "https://github.com/example/project/issues/123",
  "verified_by": "Run the minimal reproduction in both checkouts",
  "expected": "The operation succeeds",
  "baseline": {
    "commit": "1111111111111111111111111111111111111111",
    "observed": "The operation fails with the same error"
  },
  "head": {
    "commit": "2222222222222222222222222222222222222222",
    "observed": "The operation fails with the same error"
  }
}
```

Use the full `merge_base_commit` and `head_commit` from readiness. Set `review_id`
to the `review_id` in the matching `blocking_findings` entry, then inspect the exact
pair with `diffowl findings show <fnd_id> --review <review_id> --format json`.
All strings must be
nonempty. The issue must be an absolute HTTP or HTTPS URL. The two observations
must match and differ from the expected result.

The record applies only to the resolved base, merge base, `HEAD`, review policy,
and matching review observation and lifecycle state. A change to that scope
requires fresh verification. The finding retains its status and history.
After saving, DiffOwl checks that readiness still recognizes the same record.
If the finding or checkout changed during verification, query readiness again.

## Readiness

`diffowl readiness` checks the exact committed branch against a full review and any compatible, contiguous repair reviews. It does not start a review, change repository state, or migrate a database.

| Exit code | Meaning                                                       |
| --------- | ------------------------------------------------------------- |
| `0`       | Ready                                                         |
| `1`       | Not ready                                                     |
| `2`       | Git, configuration, database, or runtime state cannot be read |

Dirty files and unhandled actionable findings block readiness. A later review does not resolve earlier findings. Neither does an amend, rebase, or squash: a finding on a replaced commit still blocks while the branch has the code it flagged, and the diagnostic names that commit. A branch review keeps counting after a reword, squash, clean rebase, or base move while the branch makes exactly the change it read. The output then names the commits it read, and says when it did not read newer base code. An edit or a resolved conflict needs a new review. Checking a review against a moved base needs Git 2.40 or later. Reviews from versions without coverage evidence cannot prove readiness, so run a new full branch review. An older database needs a command that writes state before readiness can read it. Actionable output without a durable finding identity blocks readiness, because it cannot receive a disposition.

If the branch's `.diffowl.yml` produces a different review policy than it did at the merge base (where the branch split from its base), an otherwise ready branch reports `policy-changed-on-branch` until a person runs `diffowl policy accept` in a terminal. The command shows what changed and asks for confirmation; it refuses when stdin or stdout is not a terminal. Any further policy edit needs a new acknowledgement. The readiness diagnostic prints the exact command, including `--base` and, when used, `--depth`.

The JSON output includes the resolved base and `HEAD`, the review IDs that provide coverage, uncovered commits, blocker counts, and a `next_action`. Use `blocking_findings` for the IDs and statuses of this branch’s blockers, including deferred findings. Untracked blockers have no ID. The optional `pre_existing_findings` array lists verified findings and their evidence for this snapshot. `--depth` sets the expected context depth when it differs from project configuration. The [readiness contract](readiness-contract.md) defines the full policy.

## Publishing

`diffowl publish` posts what DiffOwl reviewed on the current branch, and how its findings were handled, to its GitHub pull request through your authenticated `gh` CLI. It does not start a review. Nothing else posts to GitHub unless you turn on [automatic updates](#automatic-updates).

| Option                  | Meaning                                                                           |
| ----------------------- | --------------------------------------------------------------------------------- |
| `--pr [number]`         | Pull request number. Defaults to the one open pull request for the current branch |
| `--include-findings`    | Describe each finding that is not fixed, with dismissal reasons                   |
| `--no-include-findings` | Only count findings, even when the saved choice includes them                     |
| `--dry-run`             | Print the comment to stdout and post nothing                                      |
| `--depth <depth>`       | Expected review context depth, as in `diffowl readiness`                          |

- **Snapshot.** Local `HEAD` must equal the head of the pull request. Readiness uses the current tip of the pull request's base branch on GitHub, so your checkout must have fetched it.
- **Result.** The comment says how much of the branch has a finished review at the named commit, and why that review is not current when `diffowl readiness` does not return `ready`. It also says when the review was not against the latest base branch, which can be true of a ready branch. It does not judge the pull request. Publishing a branch that is not ready succeeds with exit code 0. The command exits with code 1 when it posts nothing, except on a dry run.
- **Commits and reviewers.** The comment names up to five commits that no current review covers, oldest first. A commit reviewed only under other settings than the rest of the branch, such as another depth, is one of them. "Reviewer" names the backend and model of each review that covers the branch: the model the backend reported, or the one you requested when it reported none. A finding can come from an earlier review by another model.
- **Counts.** The counts cover the warnings and errors that reviews of the branch's current commits reported, with each finding's current status. "Open" includes regressed findings. A finding that was reported only on a commit you later rebased away is counted while it is unresolved and the branch still has the code it flagged.
- **Updates.** The command edits a comment only when you wrote it and it starts with DiffOwl's marker.
- **Privacy.** Without `--include-findings`, the comment has no finding text, file paths, dismissal reasons, or commands. It always names the reviewer, which can include the name of a custom provider. With `--include-findings`, the comment gives the status, severity, title, and location of every finding that is not fixed, and the reason you recorded when you dismissed or deferred one. Read those reasons with `--dry-run` first. This text appears as code, so it cannot mention people or link issues. On a public repository, `--include-findings` requires a typed confirmation in a terminal when a finding was ever [verified as pre-existing](#verify-a-pre-existing-finding), because that bug was already in the base branch. A later commit on your branch does not lift the requirement. A fixed finding is only counted, so it needs no confirmation. DiffOwl does not detect other findings that also affect the base branch.

Two choices are saved in your [local preferences](#local-preferences). Both are off by default.

| Command                                      | Effect                                                                |
| -------------------------------------------- | --------------------------------------------------------------------- |
| `diffowl publish auto [on\|off]`             | Update the comment in the background, or print the current choice     |
| `diffowl publish include-findings [on\|off]` | Always act as if you passed `--include-findings`, or print the choice |

### Automatic updates

`diffowl publish auto on` saves the choice and adds a section to your pre-push hook. An update starts after a review finishes, after a finding changes status, after `diffowl policy accept`, and after a push. A base branch that moves on GitHub starts nothing, so the next of these events picks it up.

- **Which pull request.** An update needs one open pull request whose head is your local `HEAD`. After a push, DiffOwl looks for it for five minutes. If you open it later, the next event finds it. An update covers the branch that is checked out when it runs. If the repository has projects in subfolders, a push updates from the project whose review or finding last changed in that worktree.
- **First comment.** DiffOwl posts one only on a pull request you opened, after a finished review of the branch, and it only counts findings. If you delete the comment, the next update posts another.
- **Findings.** With `include-findings` on, later updates refresh the findings list. Otherwise they leave a list you posted as it was, under the commit it describes, and update only the summary. A finding verified as pre-existing needs a person's confirmation on a public repository, so an update there never lists findings while there is one.
- **Uncommitted changes.** When a finding changes status and the checkout has uncommitted changes, updates wait until you push a new commit or the checkout is clean. The comment could otherwise call a finding fixed before the fix is on the pull request.
- **Base branch.** If your checkout does not have the tip of the base branch, the update fetches that commit and moves no branch.
- **Failures.** They go to `.diffowl/hook.log`. They never start a review, or block a commit, a push, or another command.

The pre-push section runs before your own checks and does not affect their result. DiffOwl refuses to add it to a pre-push hook that is not a shell script, or to one that Git ignores because it is not executable. `diffowl publish auto off` removes the section, and `diffowl hook install` refreshes it. If `core.hooksPath` names a directory outside the repository, `diffowl publish auto off` leaves the section there, because other repositories can share it. With Husky, commit the change to `.husky/pre-push`. It does nothing for teammates who have not turned updates on, so `diffowl publish auto off` leaves it there and removes only the launcher in your Git directory.

DiffOwl 0.6.0 and older do not read these choices, so they never update the comment. Update every install and hook that uses the repository before you turn one on.

## Project configuration

DiffOwl reads review policy from `.diffowl.yml` at the repository root. Commit this file. From a subfolder, DiffOwl uses the nearest `.diffowl.yml` and does not look above the root of the repository or worktree. DiffOwl deep-merges it with the defaults, so the file needs only the settings that your repository changes.

| Key                                | Default    | Meaning                                                         |
| ---------------------------------- | ---------- | --------------------------------------------------------------- |
| `context.depth`                    | `default`  | Context depth: `shallow` or `default`                           |
| `timeout`                          | `300`      | Review deadline in seconds                                      |
| `min_confidence`                   | `medium`   | Lowest finding confidence to report: `low`, `medium`, or `high` |
| `include`                          | `["**/*"]` | Globs of files to review                                        |
| `exclude`                          | See below  | Globs of files to skip                                          |
| `rules`                            | `[]`       | Extra instructions for the reviewer                             |
| `skip_doc_only`                    | `false`    | Skip changes that touch only documentation                      |
| `verbose`                          | `false`    | Include suppressed findings and extra details                   |
| `gate.fail_on_findings`            | `false`    | Exit with code 1 when actionable findings remain                |
| `publish.attribution`              | `true`     | End a published comment with a link to DiffOwl                  |
| `server.port`                      | `4096`     | Port of the local OpenCode server                               |
| `server.auto_start`                | `true`     | Start the OpenCode server when a review needs it                |
| `retention.hook_log_kb`            | `1024`     | Size limit of `.diffowl/hook.log` in KB                         |
| `retention.failed_execution_days`  | `14`       | Age limit for failed review executions                          |
| `retention.failed_execution_limit` | `200`      | Count limit for failed review executions                        |

The default `exclude` list is `**/*.lock`, `**/node_modules/**`, `**/dist/**`, `**/build/**`, and `**/.git/**`.

DiffOwl 0.6 and earlier also skipped `**/*.test.*` and `**/*.spec.*`, and saved that list to `.diffowl.yml`. If your file still has the exact list those versions saved, DiffOwl uses the current defaults and shows a notice until you remove `exclude`. A list you edited keeps skipping whatever it names, including tests.

To skip tests on purpose, add `**/*.{test,spec}.*`. Changes that touch only excluded files then pass [readiness](#readiness) without a review, so a weakened test can go unread.

When the file filters exclude every changed file, DiffOwl records a skipped review without starting a reviewer. JSON output shows `status: "skipped"` and `skipped_reason: "all-files-excluded"`. [Readiness](#readiness) accepts that review for the committed branch or repair under the same policy.

DiffOwl treats `rules`, `include`, and `exclude` as trusted input and adds `rules` to the review prompt as written.

Example:

```yaml
context:
  depth: default

timeout: 300
min_confidence: medium

include:
  - "src/**/*"

exclude:
  - "**/*.lock"
  - "**/dist/**"

focus:
  - security
  - performance

rules:
  - "Flag hardcoded secrets."
  - "Check authorization at every write boundary."
  - paths: ["src/components/**"]
    rules:
      - "Check keyboard access and ARIA labels."
```

`focus` lists risk areas for the reviewer to examine first and in more depth, in priority order: `correctness`, `compatibility`, `error-handling`, `concurrency`, `security`, `performance`, `data-loss`, `tests`, `ui`, or `accessibility`. Each name adds short built-in guidance to the prompt. Focus adds emphasis without narrowing the review, so findings outside the listed areas are still reported.

A `rules` entry is either a string that applies to every review or a `paths`/`rules` pair. Path-scoped rules are sent to the reviewer only when a reviewed changed file matches one of the globs.

Focus and rules are part of the review policy. Changing either one requires a new full branch review before `diffowl readiness` reports ready, and a change made on a branch also needs `diffowl policy accept` (see [Readiness](#readiness)). Agents need no extra flags: `diffowl review` and `diffowl readiness` both read the policy from `.diffowl.yml`.

## Local preferences

The backend, model, reasoning, [automatic reviewer](#automatic-reviewer-selection), and [publishing](#publishing) choices live in `diffowl/preferences.yml` under Git’s common directory, usually `.git/diffowl/preferences.yml`. They are never read from `.diffowl.yml`. Each repository has one preference file, which its linked worktrees and subfolder projects share. Checking out a branch cannot change it. `diffowl init` prints its path. Outside a Git repository, DiffOwl uses `.diffowl/preferences.yml` until you run `git init`.

DiffOwl 0.6 and earlier used `.diffowl/preferences.yml` and `.git/diffowl/reviewers.yml`. The first command that needs your preferences moves both into the new file. It ignores a `.diffowl/preferences.yml` that Git tracks or that sits behind a symlinked folder, because a branch could have supplied it. Older versions do not read the new file.

| Command                       | Effect                                                               |
| ----------------------------- | -------------------------------------------------------------------- |
| `diffowl backend`             | Print the selected backend                                           |
| `diffowl backend <name>`      | Select `opencode`, `codex`, `grok-build`, `claude`, or `antigravity` |
| `diffowl backend --reset`     | Return to the OpenCode default                                       |
| `diffowl model`               | Print the model for the selected backend                             |
| `diffowl model <id>`          | Set the model for the selected backend                               |
| `diffowl model --reset`       | Remove the model preference for the selected backend                 |
| `diffowl reasoning`           | Print the reasoning variant for the selected model                   |
| `diffowl reasoning <variant>` | Set the reasoning variant for the selected model                     |
| `diffowl reasoning --reset`   | Use the backend default for the selected model                       |

With no backend selected, DiffOwl uses OpenCode. Each backend keeps its own model choice, so a switch of backend does not erase the other backend's model. An older preference file that contains only `model: provider/model` selects OpenCode.

Grok Build used to be called `cursor`. You can still type that name for `--backend`, `diffowl backend`, reviewer lists, and `diffowl cursor`, and it means the same backend. DiffOwl writes `cursor` in the preference file, its database, and JSON output, so your scripts and older DiffOwl installs still recognize the backend. In `diffowl agent-hook install --client cursor`, the name means the Cursor app.

### Automatic reviewer selection

Opt in once per repository. The ordered choices are saved as `reviewers` in your [local preferences](#local-preferences). Saving or resetting the list leaves your manual backend, model and reasoning settings intact.

```sh
diffowl reviewers codex:gpt-6.2-astra claude:opus
diffowl reviewers                         # preview this session
diffowl reviewers --author opus --format json
diffowl review --base origin/main --author astra
diffowl reviewers --reset
```

Use a model ID supported by each account. The preview never starts a provider. When you run a review, DiffOwl sends the review context to the selected provider. A failed provider stops that review without trying another.

1. An explicit `--backend`, `--model` or `DIFFOWL_MODEL` bypasses the list and uses the usual manual settings for any missing choice.
2. Otherwise DiffOwl identifies the author from `--author`, then `DIFFOWL_AUTHOR`, then the current session. Codex sets `CODEX_THREAD_ID`. Claude Code sets `CLAUDECODE=1` or an `AI_AGENT` value starting with `claude-code_`. Antigravity, Cursor and OpenCode need the [author hook](#author-hooks). Sessions that disagree, or no signal, mean the author is unknown. An unrecognized explicit author stops automatic selection. Use `--author unknown` to request the first reviewer. DiffOwl does not inspect Git identities or guess who wrote a branch.
3. DiffOwl picks the first reviewer from a known different family. For example, `openai`, `codex` and `astra` select Opus in the example above. `anthropic`, `claude` and `opus` select Astra. If the author is unknown, the first reviewer wins. If the author is known and there is no known alternative family, the first reviewer wins with a warning. Names that do not say which model runs, such as `grok-build:auto` and `opencode/big-pickle`, have no known family.
4. `--reasoning` overrides saved reasoning. A saved variant applies only to the same backend and model.

The post-commit hook saves the author family and any `DIFFOWL_MODEL` override when it queues the commit. The worker uses those values even on retry and reads the current reviewer list at review time. Older queue entries have an unknown author. To identify a writer in a regular shell, run `DIFFOWL_AUTHOR=opus git commit` or set the variable for that session. If your hook points to an older CLI, run `diffowl hook install` with the updated build.

#### Author hooks

Antigravity, Cursor and OpenCode can each run models from several families, and their shells do not say which one is active. Install a hook in each repository where you use them:

```sh
diffowl agent-hook install --client antigravity   # .agents/hooks.json
diffowl agent-hook install --client cursor        # .cursor/hooks.json
diffowl agent-hook install --client opencode      # .opencode/plugins/diffowl-author.js
```

Then start a new session in the client. The hook saves the model of each conversation in `.diffowl/agent-sessions`, and DiffOwl looks it up when that conversation runs a review or commits. It saves the model name and a hash of the conversation ID, never prompts or commands, and drops a record after 30 days. If you switch models, later reviews and commits use the new one.

- The hook never approves or blocks a command. If it cannot run, for example because its paths no longer exist, DiffOwl keeps the last model it recorded for that conversation.
- The files contain the paths to Node and DiffOwl on your machine, so keep them out of commits. Add the path to the file that `git rev-parse --git-path info/exclude` prints, or `diffowl readiness` reports a local change. Linked worktrees need their own copy. Run the install command again if those paths change.
- Git cannot exclude a file it already tracks. If your project commits `.cursor/hooks.json` or `.agents/hooks.json`, do not install that hook. Use `--author` or `DIFFOWL_AUTHOR` instead.
- The OpenCode plugin works with version 2, and with version 1 from 1.3.4. The Antigravity and Cursor hooks do not support Windows yet.
- An agent started from another agent's shell inherits its variables. If the two use different families, the author is unknown.
- Without the hook, use `--author` or `DIFFOWL_AUTHOR`.

To remove a hook, delete the OpenCode file, the `diffowl-author` entry for Antigravity, or the entry that ends in `'record' '--client' 'cursor'` for Cursor.

### Model names and versions

Use the same name in `diffowl model`, `--model`, or the model part of a reviewer entry. You can mix pinned IDs and short names.

```sh
diffowl reviewers codex:luna claude:haiku
diffowl reviewers codex:gpt-6-luna claude:fable
diffowl reviewers antigravity:gemini-neon-high codex:sol
```

The preview shows your saved choice. Each review resolves a short name once, after skip checks, and reuses the result for any output repairs. A later hook retry can pick up a new release. In JSON, `requested_model` keeps your choice and `effective_model` records the ID the provider reported, or `null` when unknown.

- **Codex** checks the visible account catalog for a native name or the newest stable version in that line. A newer Sol release cannot change `luna`. Explicit IDs such as `gpt-6-luna` stay pinned.
- **Claude Code** accepts native aliases such as `haiku`, `sonnet`, `opus`, and `fable`, and full Claude IDs.
- **Grok Build (Cursor SDK)** checks the account catalog for an exact ID, then a unique alias. A bare name such as `grok` can also select the latest stable version in that line. If an alias names several models, use an ID from `diffowl grok-build models`.
- **OpenCode** keeps the provider prefix. For example, `openai/luna` only searches the `openai` catalog.
- **Antigravity** uses slugs from `agy models`. The name `gemini-neon-high` follows the Neon line at high effort. The slug `gemini-4-neon-high` pins that release. Gemini counts as Google and Claude counts as Anthropic. Other catalog examples include `gemini-4-carbon-high` and `gemini-helium-high`. You can also pair `gemini-helium` with `diffowl reasoning high`.

If a catalog has no unique match, pin an explicit ID. DiffOwl never retries a failed selection through a different reviewer. Upgrade older hook installations before saving a new backend or alias.

### Reasoning variants

Reasoning variants are backend-native names, not a shared DiffOwl scale. A model can offer `low` and `high`, `thinking`, one value, or none. DiffOwl never translates one backend's names into another's. With no preference saved, the backend default applies.

A change of model clears the old model's reasoning preference, so a stale value cannot carry over. When OpenCode, Codex, or Grok Build metadata rejects a variant, DiffOwl uses the backend default and prints the variants that the model offers. If the model offers none, the warning says so.

For Grok Build, `diffowl grok-build models` lists the efforts available on your account. If several variants offer the requested effort, DiffOwl prefers one without Max mode, then one without Fast mode. A plan with a single variant uses that variant’s parameters.

When you select `max` explicitly and `timeout` is 300 seconds or less, DiffOwl prints a warning before the review starts. It does not lower the reasoning or extend the deadline. To give a slow review more time, raise `timeout` in `.diffowl.yml`.

DiffOwl still reads the deprecated `reasoning.effort` key in `.diffowl.yml` for migration and prints a warning that names the exact cleanup. DiffOwl no longer writes that key.

## Backend tool policies

[Grok Build](how-to.md#cursor) and [Antigravity](how-to.md#antigravity) can explore only the reviewed Git snapshot. Staged reviews use the pinned index, so an unstaged edit cannot change a tool’s answer. Shallow reviews disable exploration.

At default depth, DiffOwl applies the project’s include and exclude patterns and skips hidden paths, symlinks, binary files, and files over 512 KiB. Each search covers up to 10,000 [eligible source files](../src/review/exploration.ts). In a partial clone, DiffOwl skips missing blobs. This requires Git with `--no-lazy-fetch` support. If your Git version lacks that option, upgrade Git or use `--depth shallow`.

Grok Build gets a read-only virtual filesystem with up to 8 MiB of distinct Git blobs at startup. Changed files take priority. It can read files, search text, match globs, and list directories within that snapshot. DiffOwl disables shell access, MCP, subagents, and ambient settings. If the repository guard detects a change during the review, DiffOwl rejects the result.

Antigravity can request up to three batches of four reads or literal searches. Each batch can scan up to 64 MiB of distinct Git blobs. Each read returns up to 100 numbered lines or 12,000 characters. A search returns up to 16 matching lines. After the last batch, DiffOwl asks for a final review and rejects further lookups.

The OpenCode backend allows only the read, grep, and glob tools at the default depth, and no tools at the shallow depth. DiffOwl rejects every OpenCode permission request.

The Codex backend starts each review in a read-only sandbox with approvals denied and network access turned off. The [Codex adapter notes](../src/codex/README.md) have the details.

The [Claude adapter notes](../src/claude/README.md) describe the Claude Code backend's policy.

## Failed execution retention

DiffOwl removes old failed review attempts from each repository database after it saves a new attempt.

By default, cleanup removes `failed`, `cancelled`, and `timed-out` executions that nothing references and whose last update is older than 14 days. Cleanup then keeps the 200 most recently updated executions that are still eligible. Executions with equal timestamps are ordered by insertion. To turn off one limit, set it to `0`. To turn off cleanup, set both limits to `0`.

Cleanup never removes completed, running, or interrupted executions. It also keeps every execution that a review or another database record references, and those executions do not count toward the limit. Cleanup removes an operation only when the operation has no executions and no review. Cleanup never removes reviews, findings, observations, or lifecycle events, and it does not compact the database.

Cleanup runs in its own transaction after the attempt commits. If cleanup fails, DiffOwl rolls back the cleanup and keeps the attempt. The next saved attempt runs cleanup again.

The optional Node diagnostics channel `diffowl.state.retention` publishes `{ kind: "cleanup", databasePath, deletedExecutions, deletedOperations }` when cleanup removes rows. It publishes `{ kind: "cleanup-failed", databasePath, message }` when cleanup fails. These messages do not change command output or the JSON review document.

## Files DiffOwl creates

```text
.diffowl.yml                                  # Committed project policy
.git/diffowl/preferences.yml                  # Local backend, model, reasoning, reviewer, and publishing choices
.diffowl/state.db                             # Authoritative findings backlog
.diffowl/hook.log                             # Output of hook reviews and comment updates
.diffowl/.gitignore                           # Keeps everything in .diffowl/ out of Git
```

DiffOwl writes `.diffowl/.gitignore` only when it is missing, so you can edit it.

DiffOwl 0.6 and earlier also wrote each review to a Markdown file in `.diffowl/reviews/`. DiffOwl no longer writes or reads those files and does not delete them.

Linked Git worktrees share the findings backlog of the primary checkout. Runtime files, such as hook logs and server state, belong to each checkout.
