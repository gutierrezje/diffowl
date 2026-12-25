# Project setup

Setup chooses a backend-specific model, writes project policy, and offers agent
and Git hook integration through a real terminal.

## Sub-features

- `init-codex-setup` completes setup without querying OpenCode providers.
- `init-agent-path` records the user's yes/no choices for agent instructions and
  hooks.

## Controller

Use `control-diffowl cli new-run <feature-id>` to create the target. Drive the
TTY journey below, then capture `snapshot --run <run-id>` and a manual assessment
under the shared evidence contract. The controller receipt remains inconclusive.

## How to get to it (user POV)

- Run `diffowl init` in a repository from an interactive terminal.
- Answer the model and integration prompts.

## Driving it with the CLI-control harness

Preconditions:

- Use a fresh scratch. Remove its seeded `.diffowl.yml` and preferences only
  inside that scratch.
- Select Codex first with `diffowl backend codex` so the deterministic path asks
  for a bare model ID and does not need an OpenCode provider catalog.

- **Launch.** Start `node "$DIFFOWL_BIN" init` in an isolated tmux or PTY session
  rooted at the scratch. Capture the initial screen.
- **Model.** Wait for the Codex model prompt, enter `gpt-5.4`, and wait for the
  next named prompt before sending another answer.
- **Integrations.** Answer each yes/no prompt according to the feature under
  test. Capture the final screen and process exit.
- **State proof.** Inspect `.diffowl.yml`, `.git/diffowl/preferences.yml`, AGENTS.md,
  and hook files. Each selected integration exists once; skipped integrations
  are absent. The managed AGENTS.md block queries readiness before completion,
  follows `next_action`, requires lifecycle dispositions, and emits exact proof.
  Re-running accepted setup replaces the managed block without duplicating it
  or changing surrounding instructions.

## First review without a terminal

`pnpm exec vitest run src/cli.integration.test.ts -t "first-run setup CLI"` exercises
first-run selection through the built CLI in disposable repositories. Run it when
changing setup or backend overrides.
It checks that explicit backend and model choices produce one JSON review document
without creating project config or saving preferences. It also checks that OpenCode
setup rejects a missing terminal before contacting a server.

For a live check in the disposable scratch repository:

1. Add `.diffowl-verify/` to `.git/info/exclude` to hide the controller's files.
   Delete `.diffowl.yml` and commit the deletion on `main`.
2. Create a branch and commit a small code change. Check that `git status --short` is empty.
3. Run `review --base main --backend <backend> --model <model> --format json`.
   Check that `git status --short` is still empty and `.diffowl.yml` is absent.
4. After a complete review with no blocking findings, check that
   `readiness --base main --format json` reports `ready`.

## Gotchas

- Piped stdin is not equivalent to an interactive TTY. Use the CLI-control
  harness.
- Wait for concrete prompt text instead of timing sleeps.
- Setup mutates several files. Run it only in the disposable repo and clean the
  entire scratch afterward.
