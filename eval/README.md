# DiffOwl Eval Harness

Internal tooling for measured review quality. Hidden CLI: `diffowl eval` (or `pnpm run eval`).

## Corpus

- Fixtures: `eval/corpus/`
- Pinned version: `eval/corpus-manifest.json` (outside the hashed tree — see `hashCorpus()` in `src/eval/corpus.ts`)
- Case catalog: `eval/corpus/README.md`

Cases may declare optional `steps: { patchPath, expected? }[]` in `case.json`.
When `steps` is omitted, the loader treats `change.patch` as the sole step
(existing fixtures keep working unchanged). See `src/eval/case-types.ts`.
Multi-step cases run through the identity runner in `diffowl` mode (per-step
review + persist) or apply all steps then one baseline review on the final tree.

Changing any fixture or corpus README updates `hashCorpus()`. After corpus edits:

1. Recompute the live hash (corpus tests print mismatches via manifest assertion).
2. Update `eval/corpus-manifest.json`.
3. Capture a new baseline snapshot (below).

## Reviewing a commit from history

The [history suite](history-manifest.json) covers 19 known bugs in 16
DiffOwl commits. The scorer matches findings by location, so it can miss
a correct diagnosis reported on a different line.

For tuning, use only the 11 cases tagged `development`. The CLI does
not filter by tag. Omitting `--case` also runs the five holdouts (B16,
B17, B19, B23, and W01). Reserve those for evaluation.

After `pnpm run build`, set `DIFFOWL_EVAL_MODEL` and run the development cases
from the repository root.

```bash
node dist/cli.js eval --corpus eval/history \
  --case B01 --case B02 --case B04 --case B05 --case B07 --case B09 \
  --case B10 --case B11 --case B12 --case B13 --case B18
```

Run from a full clone with no Git environment variables such as `GIT_DIR`
pointing at another checkout. DiffOwl looks up the commit in the repository
containing the suite and checks that it is reachable from `origin/main`,
falling back to local `main` when the remote-tracking branch is absent.
Use an unambiguous 7–40 digit hexadecimal ID. Each trial checks out the
commit and its ancestors in a fresh repository. The reviewer sees the
last commit without access to later fixes in that repository.

Add one `eval/history/<id>/case.json` per commit. Pin the full commit ID
and tag the case `development` or `holdout` when you label it. See
[B09](history/B09/case.json) for an example.

Keep patch fixtures and history cases in separate directories. History
cases omit `base/`, `change.patch`, `steps`, and identity expectations.
Both review modes use the suite's [review settings](history/.diffowl.yml) with CLI overrides.
The results manifest records the full commit ID. For history cases,
`patch_hash` is the SHA-256 digest of `history:<full commit ID>`.

After changing the suite, update `eval/history-manifest.json` and check it
with `pnpm exec vitest run src/eval/corpus.test.ts`. The seeded corpus
and its baselines stay unchanged.

## Running eval

Requires a model via `DIFFOWL_EVAL_MODEL` or `--model`.

Reviews run on OpenCode unless you pass `--backend codex`, `cursor`, or
`claude`. Those backends have no default model, so name one. Both arms run on
the selected backend, and each backend attaches its own output contract to
both prompts. The results manifest records the backend and, when it can be
read, its installed version. `--compare` warns when two runs used different
backends.

```bash
export DIFFOWL_EVAL_MODEL="provider/model"

pnpm run eval -- \
  --mode both \
  --trials 3 \
  --out /tmp/diffowl-eval-run
```

Do not pass `--gate` for exploratory runs or baseline captures — a baseline
_defines_ the level, so "failing" a threshold is not a meaningful outcome
there. See Gates below.

Use `--focus <name>` (repeatable) to override the `.diffowl.yml` review focus for both arms. To check that a focus does not cost recall elsewhere, run with it and `--compare` against a baseline captured without it; the comparison warns that the focus differs and still flags must-detect regressions.

Use `--case <id>` to run a subset. `--format json` prints the full results document to stdout.

Local run artifacts go to `eval/results/` (gitignored) unless `--out` is set.

## Baseline snapshots

Committed baselines live under `eval/baselines/<label>/`:

| File                | Purpose                                                                    |
| ------------------- | -------------------------------------------------------------------------- |
| `manifest.json`     | Run config, `corpus_version`, model, trials, tool versions                 |
| `eval-metrics.json` | Compact metrics-first results for reading, dashboards, and baseline review |
| `eval-results.json` | Full schema v1 report with raw runs, scores, and debug details             |
| `eval-summary.md`   | Human-readable summary focused on aggregate and per-case results           |

### Capture Policy

1. Confirm `eval/corpus-manifest.json` matches the live corpus (`pnpm run test src/eval/corpus.test.ts`).
2. Run the full corpus with `--mode both --trials 3` and a fixed model.
   Omit `--gate`: baseline captures record where we are; they cannot pass or
   fail.
3. Copy `eval-metrics.json`, `eval-results.json`, and `eval-summary.md` into `eval/baselines/<label>/`.
4. Add `eval/baselines/<label>/manifest.json` recording model, trials,
   `corpus_version`, and DiffOwl version. Record the actual metrics as
   measured — never adjust a run to look better.

Do not commit fixture-built or synthetic baselines under `eval/baselines/`. If no live snapshot exists for a label, leave that directory absent until capture is complete.

Refresh a baseline when the corpus version changes or when claiming a measured quality improvement.

## Comparing against a baseline

```bash
pnpm run eval -- \
  --compare eval/baselines/<label>/eval-results.json \
  --out /tmp/diffowl-eval-run
```

`--compare` reports regressions but does **not** change the exit code unless you also pass `--fail-on-regression` (for CI/strict runs).

Text mode writes an additional `eval-comparison.md` beside the usual results. JSON mode embeds a top-level `comparison` object.

Comparison requires matching `corpus_version`, case ids, and per-case hashes from the results manifest. Run the full corpus when using `--compare` (omit `--case`), in `diffowl` or `both` mode. These are checked before the first review runs, and so is the `--gate` file.

## Gates

Default thresholds: `eval/gates/default.json`. Pass/fail is reported in
results and sets the CLI exit code when `--gate` is used.

A trial that failed to run, for example on a quota error, is left out of every metric and
listed under errors. Gates fail when any trial failed, because the results are incomplete.

**Gates are opt-in tooling for CI/strict comparison runs, not a verdict on
the reviewer.** Per current policy (decision log, 2026-07-15): the corpus is
too small and noisy to hard-gate features, so gate output on any run is
advisory. The thresholds in `default.json` are aspirational values from plan
016, not calibrated standards — a run printing "Gates failed" means "below
those aspirational numbers," nothing more. Agents summarizing eval runs
should report the metrics, not a pass/fail verdict, unless the run was an
explicit `--fail-on-regression` comparison against a committed baseline.
