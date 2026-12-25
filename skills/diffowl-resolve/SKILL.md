---
name: diffowl-resolve
description: Investigates and resolves DiffOwl findings. For 0.3+ durable findings, records lifecycle state via diffowl findings CLI only. For legacy pre-0.3 Markdown reports, records dispositions in the report and archives when complete. Use when the user asks to resolve, address, investigate, dismiss, clear, or finish DiffOwl findings.
---

# Resolve DiffOwl Reviews

Treat DiffOwl findings as candidates, not facts. Verify each finding against the current code before changing anything.

## Prerequisite

Run this skill from a repository where `diffowl findings` lists durable findings, or where an older DiffOwl left `review-*.md` reports under `.diffowl/reviews/`. In a linked worktree, that directory is in the main checkout. An empty backlog can also mean that a review left no unresolved findings with an ID, so check for review output from this conversation or in the checkout's `.diffowl/hook.log`. If no review ran, explain that the user must first run `diffowl review` or install the post-commit hook with `diffowl hook install`; do not create an empty resolution report.

## Two Workflows

| Findings             | How to tell                                     | Resolution state                                    | Edit markdown?                    |
| -------------------- | ----------------------------------------------- | --------------------------------------------------- | --------------------------------- |
| **Durable (0.3+)**   | Findings have `fnd_*` IDs                       | `diffowl findings *` → SQLite                       | **Never**                         |
| **Legacy (pre-0.3)** | No `schema_version`, no `fnd_*` IDs in headings | `## Resolution` checklist in the timestamped report | Append/merge `## Resolution` only |

Current DiffOwl writes no Markdown reports. Reports left by 0.3 through 0.6 are **immutable snapshots**: do not append to, merge, or rewrite them, even for a human-readable checklist. Lifecycle commands update SQLite only.

## Scope

Resolve only the scope the user requested:

- **latest** or no qualifier: every finding in the newest review's output.
- **finding N**: only the finding with that number in that output.
- **finding ID**: only that finding.
- **all**: every finding that `diffowl findings` lists.

For **legacy** reports, **latest** or no qualifier means the newest `review-*.md` report by the timestamp in its filename, **latest N** means the `N` newest unresolved canonical reports, and **all** means every unresolved canonical report under `.diffowl/reviews/`. A filename or path means only that report.

For **durable** findings, take the `fnd_*` IDs from the review output itself: this conversation, or the checkout's `.diffowl/hook.log`. Without that output, use `latest:1`, `latest:2`, and so on only when the requested review is the newest review of the current `HEAD` commit, because that is the only review `latest:N` reads. Otherwise, or if you can't tell, ask for the output or the IDs.

Never infer a wider scope.

Do not reprocess legacy reports under `.diffowl/reviews/resolved/` unless the user names one or it contains an unchecked **Open** or **Deferred** disposition.

For **durable** findings, use `diffowl findings` as the unresolved backlog. A finding does not auto-resolve because a later review omitted it.

## Shared Investigation Steps

1. Read repository instructions and determine the exact scope above.
2. Run `diffowl findings`. If unresolved durable findings exist, follow the **Durable Findings Workflow** below and do not edit markdown reports.
3. Otherwise, if legacy reports exist, follow the **Legacy Report Workflow** below.
4. Select legacy reports only by their timestamped `review-*.md` filenames. Never select, edit, or archive a `latest.md` copy.
5. When the scope is a whole review or a finding number, check that review's output for numbered findings without an `fnd_*` ID, even when others have one. These quoted no code, so neither `diffowl findings` nor `latest:N` returns them. Investigate the ones in the requested scope, using the printed number to identify them. They accept no lifecycle command, and a later review does not clear them from readiness. Report any `untracked` blockers that readiness still counts.
6. Process only findings. Outside-file notes, diagnostics, and suppressed candidates are not findings unless the user explicitly asks to investigate them.
7. Investigate each finding against the current worktree, surrounding code, tests, and relevant history.
8. Classify each finding:
   - **Fixed**: changed code or configuration to address a confirmed issue.
   - **Already fixed**: the current worktree no longer exhibits the issue.
   - **Agent dismissed**: investigation showed the finding was noise or based on an incorrect assumption.
   - **User dismissed**: the user explicitly chose not to address the finding.
   - **Deferred**: valid but intentionally left unresolved.
   - **Open**: not yet investigated.
9. Fix confirmed findings using the repository's normal workflow and run verification appropriate to the changed surface.
10. Commit code fixes when the repository workflow expects commits and permissions allow it. Commit hashes belong in resolution notes only after the commits exist.

Post-commit hooks may add newer reviews while resolving, which changes what `latest:N` names. Record the `fnd_*` IDs in scope at the start and continue with those.

## Durable Findings Workflow (0.3+)

SQLite is the source of truth.

1. Run `diffowl findings` before resolving to capture the current unresolved backlog.
2. Use durable `fnd_*` IDs from the backlog or review output for lifecycle commands. If you only have `latest:N`, get the ID from `diffowl findings show latest:N --format json` before you commit anything: `fix` needs the ID, because `latest:N` stops working after the commit.
3. Inspect details as needed with `diffowl findings show <locator> --format json`. For the full backlog, prefer `diffowl findings list --format json`.
4. For a confirmed fix, run verification and commit the fix first, then record it. DiffOwl refuses a fix while `HEAD` has the same files as a commit where a review reported the finding:

```bash
diffowl findings fix <fnd_id> --note <text> --verified-by <command> --actor agent
```

5. For a false positive:

```bash
diffowl findings dismiss <locator> --reason <text> --actor agent
```

6. For intentional deferral:

```bash
diffowl findings defer <locator> --reason <text> --actor agent
```

To resolve a finding deferred earlier, reopen it first, then fix or dismiss it as above:

```bash
diffowl findings reopen <locator> --reason <why it is actionable now> --actor agent
```

7. Rerun `diffowl findings` and confirm resolved items no longer appear in the unresolved backlog.
8. Before handoff, follow the installed DiffOwl section of AGENTS.md (the shared
   [agent handoff workflow](https://github.com/gutierrezje/diffowl/blob/main/docs/agent-handoff.md))
   and re-query readiness after each code or lifecycle change. Resolution of the
   selected findings does not itself prove branch readiness. Deferred findings
   still block; report them explicitly rather than claiming ready.

Do not mark a durable finding fixed unless at least one relevant verification command completed successfully. DiffOwl records `HEAD` as the commit of the fix; add `--commit <ref>` to name an earlier one. If you are not allowed to commit, leave the finding open and say so.

**Do not** modify 0.3+ Markdown reports, append `## Resolution`, or archive reports as a proxy for durable lifecycle state.

If the target repository lacks the DiffOwl AGENTS.md section, read the linked
shared workflow and apply it directly. If neither source is available, report
the missing instructions as a blocker instead of inventing a readiness policy.

## Legacy Report Workflow (pre-0.3)

Use when `diffowl findings` is unavailable or returns no durable backlog for the scope.

1. For `latest N`, sort unresolved timestamped reports by filename timestamp and select the newest `N`.
2. Use the explicit `Finding N` heading as its stable ID. For older reports without headings, assign IDs by report order.
3. Preserve the generated review body. Merge dispositions into the existing `## Resolution` section or append exactly one section if absent; do not duplicate entries.
4. Archive the canonical report under `.diffowl/reviews/resolved/` only when every finding in that report has a checked disposition.

### Legacy Resolution Format

Use one item per finding, preserving the report's explicit `Finding N` IDs:

```md
## Resolution

- [x] Finding 1 - **Fixed**
  - Commit: `abc1234`
  - Note: Added validation for the external payload.
  - Verified: `pnpm run test`, `pnpm run lint`

- [x] Finding 2 - **Agent dismissed**
  - Note: The reported path is guarded by the caller.

- [ ] Finding 3 - **Deferred**
  - Note: Requires an upstream dependency change.
```

Checked statuses are **Fixed**, **Already fixed**, **Agent dismissed**, and **User dismissed**. Unchecked statuses are **Deferred** and **Open**.

## Rules

- Never mark a finding fixed without verifying the relevant behavior.
- Never mark a durable finding fixed without `diffowl findings fix` and `--verified-by`.
- Never modify a 0.3+ markdown report file.
- Never use **User dismissed** unless the user explicitly made that decision.
- Include a concise reason for every dismissal or deferral.
- Include commit hashes only after those commits exist.
- Do not claim a verification command passed unless it was run successfully.
- After durable lifecycle mutations, rerun `diffowl findings` and confirm resolved items no longer appear in the unresolved backlog.
- For legacy reports only: do not archive a report containing deferred or open findings.
- Archiving is not deletion. Never delete or prune review history unless the user explicitly requests deletion.
- `.diffowl` artifacts are workflow records, not code changes. Do not commit them unless the repository tracks them or the user explicitly asks.
- Do not create sidecar resolution files or temporary tracking scripts.
