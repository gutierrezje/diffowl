# Git Operations

**Generated:** 2026-06-07
**Commit:** a9a51e5

Diff collection, hand-rolled parsing, and post-commit hook management.

## Where to Look

| Task                               | Location               |
| ---------------------------------- | ---------------------- |
| Parse `git diff/show` output       | `diff.ts`              |
| Post-commit hook install/uninstall | `hook-installation.ts` |
| Post-commit review queue/worker    | `hooks.ts`             |
| Real diff fixtures for tests       | `fixtures/`            |

## Conventions

- Diff parsing is hand-rolled line-by-line, not via library.
- Hook script generated with managed section markers (`# diffowl-managed` … `# end-diffowl`).
- Hooks are non-blocking: spawns a detached worker process.
- Hook result JSON includes the reviewed commit SHA so failures can print exact retry commands.
- `git commit` exports `GIT_INDEX_FILE` and `GIT_PREFIX` to hooks, and `GIT_DIR` and `GIT_WORK_TREE` too from a linked worktree or an explicit `--git-dir`; they point Git inside the review's separate checkout back at the committing checkout. The queued review child starts through `checkoutProcess` (`environment.ts`): never with the index binding, and without the repository binding whenever its working directory has a `.git` entry to find the repository from. A work tree with no `.git` entry keeps the repository binding, its only route to the repository.
- Pending review enumeration removes orphaned `*.result.json` files but preserves results while their commit marker exists.
- Hook queue stops early on quota, auth, server, ABI, and missing OpenCode failures instead of draining the whole backlog with the same error.

## Anti-Patterns

- `parseGitDiffLine` handles quoted and unquoted paths with prefix stripping. Commit review diffs a two-parent merge against `git merge-tree --write-tree` of its parents (conflict resolutions and edits no parent made; #242), other commits against their first parent; branch review uses the merge base through `HEAD`.
- `collectGitDiff` caps output at 2MB; truncated diffs produce a diagnostic but may miss files.
- Hook worker spawns the CLI via `process.execPath` + `import.meta.url` resolved path. If the build is stale, the hook runs old code.
