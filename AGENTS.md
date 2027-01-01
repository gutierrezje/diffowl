# DiffOwl

**Generated:** 2026-07-09
**Commit:** 449f08c

Local AI code review CLI. Choose a reviewer offline, then run the review through the selected backend.

## Agent skills

### Issue tracker

GitHub Issues are the canonical tracker for non-trivial work and follow-ups. See
`CONTRIBUTING.md` for issue shape, parallel-work rules, and the pull request
quality bar.

### Triage labels

Use the GitHub workflow labels defined in `CONTRIBUTING.md`.

### Domain docs

`CONTEXT.md` defines DiffOwl's terms. Use them in issues, plans, tests, and code, and
avoid the synonyms it rules out.

## Structure

```
.
├── src/
│   ├── cli.ts              # Commander entry point
│   ├── config.ts           # .diffowl.yml load/save
│   ├── opencode/ (AGENTS.md)   # OpenCode SDK integration
│   ├── git/ (AGENTS.md)        # Git diff / hooks
│   ├── github/                 # Publish readiness to a pull request via gh
│   ├── eval/                   # Measured review quality harness
│   ├── state/                  # Durable findings state (SQLite)
│   ├── output/                 # JSON contract & findings rendering
│   └── review/ (AGENTS.md)     # Output formatting & context
├── package.json
└── tsup.config.ts
```

## Where to Look

| Task                                              | Location                                                |
| ------------------------------------------------- | ------------------------------------------------------- |
| Add CLI command                                   | `src/cli.ts`                                            |
| Run eval harness                                  | `src/eval/command.ts`, `pnpm run eval`                  |
| Corpus manifest / fixtures                        | `eval/corpus-manifest.json`, `eval/corpus/`             |
| Compare eval runs vs baseline                     | `src/eval/compare.ts`, `--compare` on `diffowl eval`    |
| Change review prompt / agent behavior             | `src/review/prompt.ts`                                  |
| Tweak diff parser                                 | `src/git/diff.ts`                                       |
| Change review text output                         | `src/review/formatter.ts`                               |
| Reviewer routing and backend registration         | `src/reviewers.ts`, `src/review/backend-selection.ts`   |
| Review pipeline engine                            | `src/review/run.ts`                                     |
| Add context source (AST, refs)                    | `src/review/context.ts`, `src/review/ast/`              |
| Adjust server lifecycle                           | `src/opencode/server.ts`                                |
| Handle SSE events / settlement                    | `src/opencode/client.ts`, `src/opencode/settlement.ts`  |
| Findings lifecycle (resolve/dismiss/defer/reopen) | `src/state/lifecycle.ts`, `src/state/findings-query.ts` |
| Persist review runs / reconcile findings          | `src/state/persist.ts`, `src/state/reconcile.ts`        |
| Finding fingerprints / durable ids                | `src/state/fingerprint.ts`                              |
| `--format json` review document                   | `src/output/json.ts`                                    |
| Findings list/detail CLI rendering                | `src/output/findings.ts`                                |
| Pull request comment content / publishing         | `src/github/comment.ts`, `src/github/publish.ts`        |
| Automatic pull request comment updates            | `src/github/auto-update.ts`, `auto-update-worker.ts`    |
| Verify CLI or provider behavior                   | `.agents/skills/verify-diffowl-*/` (linked for Claude)  |
| Landing page web fonts (run by hand)              | `scripts/subset-fonts.py`, `docs/fonts/`                |

## Conventions

- ESM only; imports include `.js` extension.
- Node built-ins over third-party where possible.
- Shell out via `execa`, never raw `child_process`.
- Config defaults in `DEFAULT_CONFIG`; always deep-merge.
- Spinner: start → update → stop/succeed/fail. Never leave spinning.
- CLI errors: `chalk.red` + `process.exit(1)`. Hook mode exits 0 even on failure.

## Style

- Use conventional commit messages and PR titles: `type(scope): summary`.
- Valid types: `feat`, `fix`, `docs`, `chore`, `refactor`, `test`. Scopes are optional; use the affected area when helpful.
- Add a `CHANGELOG.md` entry under `[Unreleased]` in the same PR when a change affects DiffOwl users: commands, output, review results, supported platforms, or fixes they could have hit. Skip it for CI, tests, refactors, and the eval harness.
- Prefer `const`, early returns, type inference, and dot notation.
- Avoid `any`, unnecessary destructuring, and premature single-use helpers.
- Keep logic inline unless a helper is reused, hides a complex boundary, or names a clear independent concept.
- Keep supporting helpers close to and below the main exported logic when that improves readability.
- Comment non-obvious constraints and surprising behavior, not routine assignments or control flow.
- Avoid mocks where practical; test observable behavior against real implementation paths.
- Use dynamic imports for heavy dependencies needed only on narrow code paths.

## Anti-Patterns

- `inspectReviewText` in `src/review/document.ts` is the single review-document contract. Streaming stays `open` until the `FINAL_REVIEW_JSON` marker plus a closed JSON object; `looksLikeCompleteStructuredReview` is `inspect.kind !== "open"`. Finished views (`parseStructuredReview`, idle `ifFinished`) treat a missing marker as invalid. Invalid documents retry up to `SCHEMA_VALIDATION_MAX_ATTEMPTS` then throw; there is no drop-and-succeed path. Change prompt, parser, and detector together.
- `parseDiff` is regex-based and brittle. Test against real `git diff` output when touching.
- `runReview` SSE loop timeout is `config.timeout` (default 300s). The `settled` flag logic is complex; race conditions easy.
- `spawnServer` writes PID to `.diffowl/server.pid`; `stopServer` reads it. PID reuse edge case unhandled.
- Hook script uses `shellQuote` with single-quote escaping. Never inject unsanitized paths.
- `buildReviewPrompt` concatenates user rules/globs directly into prompt. Assume trusted config.

## Commands

```bash
pnpm run build      # tsup → dist/cli.js
pnpm run lint       # oxlint + tsc --noEmit
pnpm run test       # vitest
node dist/cli.js <command>   # run this checkout's build

diffowl init        # create .diffowl.yml
diffowl review --base <base-ref>
```

## Dogfooding

Keep the global `diffowl` a released install (`npm install --global diffowl`) so
other projects never run in-progress work. Do not `pnpm link --global` a branch
build.

- Worktrees of this repo share `.git/hooks` and `.diffowl/state.db`. Migrations
  are forward-only, so the build that reviews this repo must be at least as new
  as every migration applied to that database.
- Review this repo with the build in a dedicated worktree detached at
  `origin/main`. From the checkout under review, run
  `node <dogfood-worktree>/dist/cli.js` for `review`, `readiness`, and `findings`.
- Do not install the post-commit hook in this repo. All worktrees share it, and
  it would review every commit. If `hook status` finds one from earlier setup,
  run `hook uninstall`. Test hook changes in a disposable repository.
- After merges, refresh it: `git checkout --detach origin/main`,
  `pnpm install --frozen-lockfile`, `pnpm run build`.
- Turn on automatic pull request comments with that build too:
  `node <dogfood-worktree>/dist/cli.js publish auto on`. The pre-push hook keeps the
  path of the build that ran this, and a released install can fail to read reviews
  saved by a newer build.
- Verify unreleased migrations in a disposable repository, never against the
  shared `state.db`.

## Review loop

Review the full branch at two points, never after each commit:

1. **When the PR opens:** run `diffowl review --base <base-ref>`. Fix its findings
   in one batch and verify each fix with focused checks.
2. **Before merge:** if code changed, or the base or history changed enough to
   invalidate the first review, run it once more on the final head. Otherwise
   reuse the first review.

For a very large PR, add one full-branch review at a coherent midpoint. After the
second review, use `diffowl review --commit <sha>` only for a repair that touches
security, data, migrations, or concurrency, or that redesigns reviewed code.
Verify any other repair directly.

At handoff, follow the [agent handoff workflow](docs/agent-handoff.md) and query
`diffowl readiness --base <base-ref> --format json`. This section decides when to
review, so it overrides two readiness actions:

- `review-uncovered-change`: do not review the commits one by one. Before the
  second review, leave them for it. After it, apply the repair rule above.
- `review-branch`: run it only at the points above.

Tell the user the readiness result, the reason, and the next step in a sentence.
Include the JSON, unchanged, only when another agent or tool will read it or the
user asks.

If commits landed after the last review, name each one and how you verified it. Do
not report that branch as `ready`.

## Key Configs

| Tool  | File                       | Notes                     |
| ----- | -------------------------- | ------------------------- |
| Build | `tsup.config.ts`           | Single entry `src/cli.ts` |
| TS    | `tsconfig.json`            | ESM, strict               |
| CI    | `.github/workflows/ci.yml` | —                         |

## Notes

- After changing `src/**`, rebuild before running `node dist/cli.js`; the global binary and the dogfood build do not pick up branch changes.
- Run `pnpm run lint` before committing. Exercise changed CLI paths with the rebuilt binary in a disposable repository.

## Verification

Choose verification by risk. Prefer integration and end-to-end checks for user journeys and property tests for rules across many inputs.

1. **Name the bug class each property prevents.** For example, a stale reply must never satisfy a newer request.
2. **Show the property catches the bug.** Reproduce a historical failure or deliberately break the implementation in a disposable checkout. Confirm the check fails for the intended reason and passes with the fix.
3. **Assert observable outcomes.** Check which reply reaches the caller. Leave polling frequency, internal state and call order flexible unless the contract requires them.
4. **Retire redundant examples.** Once a property covers a regression, keep only examples and unit tests that catch distinct failures.
5. **Separate product policy from enforcement.** Capture choices such as retry limits in a few explicit acceptance tests. Check that the mechanism respects the chosen limit without hard-coding today's value throughout the suite.

Reproduce bugs before fixing them when practical. Use `/tdd` on request or when a cheap failing check helps.

For consequential races or state machines, consider a small TLA+ model. State its bounds and assumptions, then replay critical event orders against the implementation. See the [review publication check](verification/README.md).

## Cursor Cloud specific instructions

- The base env supplies Node `>=22.14.0` and pnpm; bootstrap with `pnpm install --frozen-lockfile`.
- Full `diffowl review`/`eval` needs an external OpenCode provider (`npm i -g @opencode/cli`, then authenticate). Offline surfaces (`hook`, `findings`, config, build/lint/test) run without it.
- `pnpm run test` creates hundreds of throwaway git repos and commits. When the global git config enables commit signing (Cursor Cloud sets `commit.gpgsign=true` with an SSH signing program), every test commit blocks on the signer and the suite times out. Run tests with signing disabled:

  ```bash
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false pnpm run test
  ```

  This drops the suite from ~4.5 min (with timeouts) to ~15s and does not touch your global config or the agent's own signed commits.
