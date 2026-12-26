# Contributing to DiffOwl

GitHub Issues are the canonical tracker for non-trivial DiffOwl work. Linear is
historical and should not receive new issues.

## Set up a development checkout

```bash
git clone https://github.com/gutierrezje/diffowl.git
cd diffowl
pnpm install
pnpm run build
node dist/cli.js --version
```

Run this checkout with `node dist/cli.js`. Don't link it globally: other projects
would then run your unreleased build. To review DiffOwl with DiffOwl, see
[Dogfooding](AGENTS.md#dogfooding).

Run the checks:

```bash
pnpm run lint
pnpm run test
```

After you change `src/**`, run `pnpm run build` before you test with
`node dist/cli.js`.

## From idea to merge

1. Create or claim one GitHub issue with an outcome, reason, acceptance criteria,
   and explicit exclusions.
2. Use one branch and one worktree per active issue. Keep unrelated changes in
   separate worktrees.
3. Open a draft pull request early when feedback on direction or scope would
   prevent rework.
4. Make the smallest coherent change that satisfies the issue.
5. Run focused checks while iterating, then the full checks warranted by the
   change.
6. Run a full-branch DiffOwl review when you open the pull request. Run it once
   more before merge if the [review loop](AGENTS.md#review-loop) calls for it. Fix
   each finding or record an explicit dismissal or deferral with evidence.
7. Follow the [pull request standard](#pull-request-standard). Update the
   evidence as you address feedback.
8. Merge only after CI is green and every review thread has a disposition.

A tiny, obvious fix may skip the issue and use the pull request as its complete
record.

## Verification automation

Run `pnpm run format` before submitting changes and `pnpm run format:check` to
check formatting without editing files. The formatter excludes evaluation corpus
fixtures and recorded baselines to preserve their exact contents. CI checks the
remaining files.

Run `pnpm run verify:package` to build and pack the package, install the tarball
with its production dependencies in a temporary project, and check the installed
CLI's version and help. This requires package-registry access but no provider
login. The command removes its temporary project when it finishes. CI runs this
check on each supported platform and Node version in its matrix.

The live eval integration test requires both a nonblank `DIFFOWL_EVAL_MODEL` and
an explicit opt-in. Set the model in your environment, then run
`pnpm run test:eval:live`. That command enables the live test on every platform;
setting the model alone does not enable it during `pnpm test`. To include it in a
direct Vitest run, also set `DIFFOWL_EVAL_INTEGRATION=1`. Live evaluation requires
an authenticated provider and can incur usage charges.

Run `pnpm run test:verification` when changing the verification controller or its
feature assertions. The suite drives public controller commands in disposable
repositories, including known-good cases and deliberately stale evidence. It
requires Git, Bash, Node, and pnpm; it does not require a model or provider login.
CI runs it on Ubuntu with Node 22.14 and retains failed verification evidence for
seven days as a workflow artifact.

An automated run must match the Git-visible source, binary, and controller recorded by
`new-run` before executing and before accepting a result. Source must also stay
stable while `new-run` builds the binary. An identity mismatch
leaves the attempt inconclusive; create a fresh run after the checkout settles.
Keep its receipt and diagnostics instead of replacing a failed attempt with a
later success. `doctor` remains available to diagnose prerequisites explicitly.

When strengthening an assertion, first demonstrate a defect it misses, then
check that the repair still accepts a known-good case through the same interface.
These tests establish the controller's offline behavior, not live provider
compatibility or review quality. The
[research and experiment note](docs/research/verification-automation-2026-10-15.md)
explains the scope and evidence.

## Database schema release gate

Keep at most one unreleased database schema version. If the latest published
release uses schema N, ordinary development may use N or N+1. The first schema
change creates N+1; subsequent changes extend that same migration until a release
ships it. A feature PR, merge, or package-version edit does not start another
schema cycle. A release without a schema change consumes no schema number.

Released migrations are immutable. Verify the latest published package/tag
against `src/state/migrations/released-migrations.test.ts`. Run that guard test
with migration verification; it rejects extra schema numbers and migration files.
The release ledger is maintained manually, not discovered from the network by CI.

The maintainer releasing a pending schema must:

1. Confirm the published package version and `gitHead` with `npm view diffowl
version gitHead --json`, and check the corresponding release tag's schema.
2. Freeze the pending SQL in the release commit. Append its version, intended
   package release, and SHA-256 of the exported SQL to `RELEASED_MIGRATIONS`, and
   advance `LATEST_RELEASED_SCHEMA_VERSION` in the same test file.
3. Run the release guard, fresh-creation tests, and upgrades from the last
   published schema before publishing the package and release tag.
4. Confirm the registry's version and `gitHead` match that release commit before
   starting another schema number. If publication is deferred or fails, keep
   using the pending number and restore the ledger's published boundary for
   ordinary development; release preparation alone does not count as shipping.

A release without schema changes leaves the ledger unchanged.

Test upgrades from the latest released schema into the accumulated unreleased
migration, as well as fresh database creation. An earlier development build may
have used the same number with different SQL: preserve checksum rejection.
Back up or explicitly recreate disposable development state; never rewrite its
migration history or reset an existing user database to make verification pass.

This rule governs SQLite migrations, not JSON/API contract versions or review
policy hashes, whose compatibility identities must change when their semantics
change. See the [durable-state verification recipe](.agents/skills/verify-diffowl-cli/features/durable-state.md).

## Homebrew release

[gutierrezje/homebrew-tap](https://github.com/gutierrezje/homebrew-tap) installs
the package from npm, so publish to npm first. The tap checks npm once a day and
opens a pull request for a new version. To update it right after a release:

1. Start the check:

   ```bash
   gh workflow run autobump.yml --repo gutierrezje/homebrew-tap
   ```

2. Open the new pull request. Confirm the version, then select **Approve
   workflows to run**. GitHub holds CI on pull requests that a workflow opens.
3. When CI passes, publish the commit you reviewed:

   ```bash
   gh workflow run publish.yml --repo gutierrezje/homebrew-tap --field pull_request=<number> --field head_sha=<commit>
   ```

Do not use the merge button. It skips the prebuilt packages (bottles), so every
user would run `npm install` and could get different dependency versions. The
workflow adds the change to `main` and closes the pull request.

If CI fails with `ETARGET`, a dependency may be too new. Homebrew ignores npm
packages published in the last day, so rerun CI a day later.

## Parallel work

Each active issue owns one branch, worktree, and pull request. Do not run two
write-capable agents against the same files or tightly coupled modules. Parallel
investigation is fine; overlapping implementation should be sequenced.

Keep a pull request focused on one outcome. Split it when parts can ship or roll
back independently, require different reviewers, or carry unrelated risk. Keep
the work together when splitting would create an invalid intermediate state or
duplicate the same invariant across multiple pull requests.

## Labels

Use type labels such as `bug`, `enhancement`, `refactor`, `documentation`,
and `research` to describe the work. Integration labels identify the affected
agent surface: `integration:codex`, `integration:cursor`, and
`integration:opencode`.

Workflow labels have precise meanings:

| Label             | Meaning                                                        |
| ----------------- | -------------------------------------------------------------- |
| `needs-triage`    | The maintainer has not classified the issue yet.               |
| `needs-info`      | Work is waiting for evidence or a product answer.              |
| `needs-design`    | The outcome is known, but the design is not settled.           |
| `ready-for-agent` | The issue is specific enough for autonomous execution.         |
| `ready-for-human` | Live maintainer judgment or implementation is required.        |
| `human-gated`     | A measurement or decision must be performed by the maintainer. |
| `blocked`         | A named dependency prevents progress.                          |
| `tracking`        | The issue tracks a larger outcome through linked issues.       |

Assignment means someone is actively working on the issue. Leave ready backlog
items unassigned so they remain available to claim.

## Pull request standard

Start with the three sections in the [pull request template](.github/PULL_REQUEST_TEMPLATE.md).
A sentence or two per section can be enough for a small fix.

- **Why** — Describe the problem and what changes for users or the system.
  If there's an issue, use `Closes #123` when the PR completes it or `Refs #123`
  when work remains.
- **How** — Tell reviewers where to start and what could go wrong. Explain the
  decisions and tradeoffs that matter for review. Separate the core change
  from mechanical edits.
- **Evidence** — Lead with what you observed. For a bug fix, show how the same
  check behaved before and after the fix. Include exact commands, results, and
  anything you couldn't verify. Link durable artifacts when useful.
  Summarize the full-branch DiffOwl review and account for each review finding.
  Describe the fix and how you verified it, give evidence for dismissal, or
  explain the deferral and link its issue.

Add these sections only when they apply. Omit empty headings.

- **Release impact** — Explain what users or maintainers need to know before
  upgrading, such as changed CLI defaults, JSON compatibility, or a database
  migration.
- **Follow-ups** — Identify work deliberately left out of this PR and link the
  issues that track it.
