# Agent handoff

Before declaring completion, handing work to another agent, or opening a pull
request, obtain a current `diffowl readiness --format json` result from the
implementation checkout. The [readiness contract](readiness-contract.md) owns
the policy; every client follows the returned `next_action`. Tests, provider
success, a quiet findings summary, and saved Markdown are not readiness proofs.

Reading an existing state database requires a writable OS temporary directory
for a private SQLite snapshot. The query leaves repository state unchanged, but
a strict read-only execution sandbox can deny that temporary write. Preserve
the resulting exit 2 and diagnostic; use only temporary-write access permitted
by the caller's execution policy.

## Query and act

1. Select the intended base ref. Run
   `diffowl readiness --base <base-ref> --format json`; omit `--base` only when the
   locally detected default branch is intended. Retain stdout and the process
   exit status even when nonzero. Keep using the base ref on subsequent queries
   so that a moved base is checked. If reviews use an explicit `--depth`, pass that
   same depth to readiness.
2. Accept schema version 1. Exit 0/result `ready` allows `handoff`; exit 1/result
   `not-ready` requires the returned action; exit 2/result `error` reports a read
   failure. A failed launch, malformed JSON, unknown version/action, or
   inconsistent process exit and JSON is an operational blocker. Preserve its
   diagnostic; never translate it to a missing review or a ready result.
3. Follow exactly one action below, within the task's authority, then re-query.
   The query is read-only. Reviews, waits, and lifecycle mutations are separate,
   explicit workflow actions. Re-query just before starting a review so a hook
   or another agent's running work is consumed instead of duplicated. Avoid
   concurrent review owners for the same scope.
4. Re-query after changes to code, base/HEAD, review policy, review execution or
   publication, and finding state. Finish only with a fresh proof immediately
   before handoff or an explicit blocker identifying the missing action or
   authority. Elapsed time never turns pending or failed work into ready.

| `next_action`               | Workflow action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wait`                      | Wait on the existing runner or hook queue, then re-query. Do not start another review. If the runner cannot be observed or never settles, report pending work as the blocker.                                                                                                                                                                                                                                                                                                                                                                                             |
| `review-branch`             | Inspect any input-coverage diagnostic first; fix the collection problem before retrying, and report a blocker if it cannot be repaired. Do not repeat an unchanged review that cannot establish coverage. Confirm the checkout is clean and HEAD still equals `target.head_commit`. Run one `diffowl review --base <target.base_commit>` with the expected policy/depth. This supplies the missing complete branch checkpoint. A rebase, amend, or moved base needs one only when the branch no longer makes exactly the change that was reviewed.                        |
| `review-uncovered-change`   | Preserve the checkpoint and repair IDs. Review only `coverage.uncovered_commits`, in order, using `diffowl review --commit <sha>` from the handoff checkout. DiffOwl reviews each commit in its own disposable checkout, so the handoff checkout can stay where it is. Re-query between reviews; do not repeat covered commits.                                                                                                                                                                                                                                           |
| `acknowledge-policy-change` | The branch's `.diffowl.yml` yields a different review policy than the merge base's; `policy_change.base_policy_sha256` and `policy_sha256` are the two sides. Stop and ask the user. Do not change review policy to reach readiness, and do not edit, script, or fake the acknowledgement: the user reviews the change and runs, in a terminal, the exact command in `diagnostic`: `diffowl policy accept --base <target.base_commit>` plus `--depth <depth>` when readiness was queried with `--depth`. If the change was not requested, revert it. Re-query afterwards. |
| `disposition-findings`      | Inspect the durable candidates and record each decision through the lifecycle below. Re-query after every mutation.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `commit-or-restore`         | Commit the coherent verified changes when authorized, or restore only explicitly disposable/authorized edits. Preserve unrelated work. If neither action is authorized, report the dirty checkout as blocked.                                                                                                                                                                                                                                                                                                                                                             |
| `inspect-failure`           | Inspect the readiness `failure` object for the target, execution ID, outcome, timestamp, and last phase when available. Match execution IDs to runner output; inspect publication when a completed execution has no review. Repair its cause within scope, re-query, then explicitly retry the failed target if still required. Stop with the failure evidence if it persists; do not retry indefinitely.                                                                                                                                                                 |
| `repair-dependency`         | Report and repair the named Git/config/database/runtime read failure within scope. Schema migration is a separate explicit write; incompatible versions need a compatible CLI. Re-query after repair.                                                                                                                                                                                                                                                                                                                                                                     |
| `handoff`                   | Emit the current proof below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

A latest-commit or staged review cannot substitute for a complete branch
checkpoint. Readiness decides whether existing checkpoint plus repair coverage
is sufficient; clients do not implement their own freshness or coverage policy.
Keep the handoff checkout until the final query even if a review runner cleans
up its own temporary worktree.

An `abandoned-runner` failure has a persisted `running` outcome but no terminal
result or live owner. Its timestamp is the last time it was reported running,
not the time it stopped; use the execution ID and last known phase to find the
stalled work. For a `hook-queue` failure, `diffowl hook status --format json`
shows queue state but does not currently provide cause details; inspect
`.diffowl/hook.log` for hook output when available. See
[issue #247](https://github.com/gutierrezje/diffowl/issues/247) for that hook
diagnostic gap. Readiness does not print raw provider output or credentials.

## Review policy changes

Never loosen or otherwise change review policy (`include`, `exclude`, `rules`,
`min_confidence`, context depth including `--depth`, `skip_doc_only`) to reach readiness without the
user's approval. Readiness compares the effective policy in the working tree with
the policy `.diffowl.yml` defines at `target.merge_base_commit`. A mismatch yields
`policy-changed-on-branch` with `acknowledge-policy-change` even when coverage is
complete. Surface it to the user, with `policy_change.base_policy_sha256` and
`policy_sha256` and the command from `diagnostic`, and wait. Only that command
(`diffowl policy accept --base <target.base_commit>`, plus `--depth <depth>` when the
query used `--depth`), run by a person in an interactive terminal, clears it; it refuses
non-interactive callers, so an agent that reaches it should stop rather than look for a
workaround. The acknowledgement covers exactly one (base policy, branch policy) pair, so
any further policy edit needs a new one; a moved base with unchanged policies does not.

## Finding dispositions

Use `blocking_findings` from readiness for this branch. The repository backlog
can include unrelated work and omits deferred findings. Inspect each ID with
`diffowl findings show <fnd_id> --review <review_id> --format json`, using the
`review_id` in the same readiness entry, and verify the concern against the
current branch. An unscoped ID may show a newer observation from another review.
If an older CLI only returns counts, use exact review receipts to establish scope
or report the missing IDs as a blocker.

Reopen a deferred finding before fixing or dismissing it. Record each decision
with its durable ID.

```sh
diffowl findings reopen <fnd_id> --reason '<why it is actionable now>' --actor agent
diffowl findings fix <fnd_id> --note '<fix evidence>' --verified-by '<passed check>' --actor agent
diffowl findings dismiss <fnd_id> --reason '<reproducible non-bug evidence>' --actor agent
diffowl findings defer <fnd_id> --reason '<reason and follow-up>' --actor agent
```

Verify and commit a fix before recording it. DiffOwl refuses a fix while `HEAD`
has the same files as a commit where a review reported the finding. It records
`HEAD` as the commit of the fix; add `--commit <sha>` to name an earlier one. If
you may not commit, report the finding as blocked. Always pass `--actor agent`;
only a person in a terminal can record a decision as `user`. Deferrals still block handoff. Report untracked blockers explicitly
because they have no lifecycle ID. A later review omitting a finding cannot
resolve it. Never dismiss a real issue to reach ready or edit the stored state.

### Verify a pre-existing issue

If the same failure occurs on the merge base and `HEAD`, track it separately.
Reproduce it in both clean snapshots and record the expected and observed
results in an attestation. Use the full finding ID and `review_id` from the
matching `blocking_findings` entry in readiness. Inspect that exact pair with
`findings show <fnd_id> --review <review_id> --format json`. Include an absolute issue URL.
See the [evidence format](reference.md#verify-a-pre-existing-finding). Keep the
evidence file outside the checkout.

```sh
diffowl findings verify-pre-existing <fnd_id> --base <base-ref> --evidence <path> --actor agent
```

Use the same `--depth` as readiness when one was selected. The command trusts
the operator's attestation. It does not run the reproduction or fetch the issue.
Re-query readiness and report any `pre_existing_findings` in the handoff. The
finding keeps its lifecycle status. A changed base, `HEAD`, policy, review
observation, or lifecycle state requires fresh verification. Leave an unverified
finding blocked.

## Handoff proof

Match the report to its reader:

- **A person:** state the result, the reason, and the next step in a sentence, and
  give the total finding blockers (`open + regressed + deferred + untracked`) if
  there are any. Do not paste the JSON unless they ask for it.
- **Another agent or a tool:** attach the final CLI JSON unchanged, with the full
  commit and review IDs. A mutable report alias cannot identify the reviewed
  change.

Report a dirty worktree or operational error separately. Either can prevent
handoff even with zero finding blockers.

For not-ready or error, name the unresolved action/diagnostic. If no valid
response exists, report the command, process failure, and stderr instead; do not
fabricate proof fields. Verification results can still be reported, but the
branch is not ready. Any subsequent mutation invalidates this result and requires
a new query. A ready proof is local review evidence; it does not grant commit,
push, or merge authority.

## Client adapters

`diffowl init` can install the common loop in its managed AGENTS.md block. For
existing installations, replace that block with the current instructions when
setup offers it; preserve the surrounding project instructions. The installed
block works without downloading this document.

Each client needs only a pointer to the shared instructions, not its own action
table or readiness calculation:

| Client        | Adapter/example                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex         | Keep the managed block in the project `AGENTS.md`; report its result as described in [Handoff proof](#handoff-proof).                                         |
| Claude Code   | In `CLAUDE.md`, add: “Before completion, read and follow the DiffOwl section in AGENTS.md.” Its optional SessionStart findings summary supplies context only. |
| Cursor        | In a project rule, add: “Before completion, read and follow the DiffOwl section in AGENTS.md.”                                                                |
| Generic agent | Load the DiffOwl section of AGENTS.md into the task instructions and capture both stdout and exit status from the CLI.                                        |

Live headless Codex, Claude Code, and Cursor CLI runs followed these adapters
for ready and dirty checkouts. The Cursor editor itself was not exercised. See the
[2026-10-28 verification record](verification/cross-client-2026-10-28.md).

For this repository, [AGENTS.md](../AGENTS.md) points directly to this workflow.
All clients use the same CLI response and lifecycle; no MCP or forge is required.
