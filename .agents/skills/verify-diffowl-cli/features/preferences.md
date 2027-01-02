# Backend and model preferences

Preference commands let a user select OpenCode, Codex, Cursor, Claude, or Antigravity and preserve one model
per backend without rewriting committed project policy.

## Sub-features

- `preference-select` switches backends and stores backend-specific models.
- `preference-model-options` stores optional model-specific choices without
  inventing one shared capability list.
- `preference-preserve-policy` leaves `.diffowl.yml` byte-for-byte unchanged.
- `preference-reset` removes only the selected preference requested by the user.

## Controller

Preview with `control-diffowl run cli <feature-id> --dry-run --json`, then run
without `--dry-run`. Inspect the preference and policy observations in the receipt.

## How to get to it (user POV)

- Run `diffowl backend`, `diffowl backend opencode`, or `diffowl backend codex`.
- For Claude selection and review, follow the [Claude Code recipe](claude-code.md).
- Run `diffowl model <id>` for the selected backend.
- Run `diffowl backend --reset` or `diffowl model --reset`.

## Driving it with the capture harness

Preconditions:

- Use the scratch created by the CLI workflow; provider authentication is not
  required because selection must not start a review.
- Copy `.diffowl.yml` to `$EVIDENCE/policy-before.yml`.

- **Select Codex.** Capture `node "$DIFFOWL_BIN" backend codex`, followed by
  `node "$DIFFOWL_BIN" model gpt-5.4`.
- **Select OpenCode.** Capture `node "$DIFFOWL_BIN" backend opencode`, followed
  by `node "$DIFFOWL_BIN" model provider/updated-model`. This differs from the
  scratch's seeded value, so the resulting-state check is meaningful.
- **Inspect.** Capture `node "$DIFFOWL_BIN" backend`. Copy
  `.git/diffowl/preferences.yml` to the evidence directory. It records both models
  and the selected backend; `.diffowl.yml` still matches the before copy.
- **Reset.** Exercise only the reset behavior changed by the patch. Confirm the
  unrelated backend model remains in the preference file.
- **Model options.** When the patch adds a model-specific choice such as a
  reasoning variant, discover the actual command from `--help`, use a value from
  that backend's current model catalog, and inspect its stored scope. This CLI
  check proves selection and persistence only; use the provider skill to prove
  the runtime received it.

## Gotchas

- Preferences live in Git's common directory, not beside every worktree. Keep this recipe in the disposable repo.
- Use a bare Codex model ID and `provider/model` for OpenCode; format rejection is
  part of the user contract.
- Runtime availability printed by `diffowl backend` is informational. It does not
  prove authentication or a working review.

## Automatic reviewer selection

In a disposable repository with no `DIFFOWL_MODEL` override, record the manual
preferences and run `diffowl reviewers codex:luna claude:opus`.
Preview with `diffowl reviewers --author luna --format json` and then
`--author opus`. Expect `route.candidate.model` to change from `opus` to
`luna`. Run `diffowl reviewers --reset` and compare manual preferences
byte for byte. These previews require no provider login. The CLI integration
suite exercises branch reviews through both fixture executables. The hook queue
suite drains mixed authors twice to check retry behavior.

## Antigravity

- In a disposable repository, preview `diffowl reviewers antigravity:gemini-neon-high codex:luna`
  with `--author luna` and `--author gemini`. Confirm each selects the other family.
- Stage a synthetic change. With `agy` already signed in (on Linux, with a clean profile),
  select a model from `agy models` and run `diffowl review --staged --depth shallow --backend antigravity --model <slug> --format json`.
  Check the requested slug, a null `effective_model`, SQLite and unchanged Git state.
- For default depth, commit a separate source file with a unique search term on
  one line and a random code on another. Replace the code in the working tree
  only. Stage a related change. Add a project rule asking the reviewer to search
  for the term, read the matching file and include the code in its summary.
  Run the review without `--depth shallow`. Verify the JSON and SQLite contain
  the committed code and the fixture stayed unchanged, including ignored files.
- Test global hooks, MCP and plugins in disposable profiles. On Linux, check
  that each blocks startup without publishing a review. On macOS and Windows, check
  that the review succeeds and none of them starts. On macOS, link the disposable
  profile's `Library/Keychains` to the real one to stay signed in. Leave the user's profile and
  authentication untouched.
