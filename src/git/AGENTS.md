# Git Operations

**Generated:** 2026-06-07
**Commit:** a9a51e5

Diff collection, hand-rolled parsing, and post-commit hook management.

## Where to Look

| Task                                            | Location               |
| ----------------------------------------------- | ---------------------- |
| Parse `git diff/show` output                    | `diff.ts`              |
| Post-commit and pre-push hook install/uninstall | `hook-installation.ts` |
| Post-commit review queue/worker                 | `hooks.ts`             |
| Real diff fixtures for tests                    | `fixtures/`            |

## Conventions

- Diff parsing is hand-rolled line-by-line, not via library.
- Hook script generated with managed section markers (`# diffowl-managed` … `# end-diffowl`).
- Hooks are non-blocking: spawns a detached worker process.
- Hook result JSON includes the reviewed commit SHA so failures can print exact retry commands.
- `git commit` exports `GIT_INDEX_FILE` and `GIT_PREFIX` to hooks, and `GIT_DIR` and `GIT_WORK_TREE` too from a linked worktree or an explicit `--git-dir`. The queued review child starts through `childEnvironment("repository")` (`environment.ts`): without the index binding, which belongs to the finished commit, and with the repository binding, which still names the repository under review. Git run inside the review's disposable checkout is bound to that checkout instead (see `src/review/AGENTS.md`).
- The pre-push section goes before the user's own checks. Git reads the hook's exit status, so a section after them would hide a failed check and let the push through. It runs in a background subshell that leaves the pushed refs on standard input to those checks.
- Pending review enumeration removes orphaned `*.result.json` files but preserves results while their commit marker exists.
- Hook queue stops early on quota, auth, server, ABI, and missing OpenCode failures instead of draining the whole backlog with the same error.

## Anti-Patterns

- `parseGitDiffLine` handles quoted and unquoted paths with prefix stripping. Commit review diffs a two-parent merge against `git merge-tree --write-tree` of its parents (conflict resolutions and edits no parent made; #242), other commits against their first parent; branch review uses the merge base through `HEAD`.
- `collectGitDiff` caps output at 2MB; truncated diffs produce a diagnostic but may miss files.
- Hook worker spawns the CLI via `process.execPath` + `import.meta.url` resolved path. If the build is stale, the hook runs old code.
