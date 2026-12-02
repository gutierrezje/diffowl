# DiffOwl CLI verification map

Use `skills/verify-diffowl/control-diffowl cli capabilities --json` for the
executable inventory. Every feature uses a freshly built binary and one
disposable Git repository. Setup writes the source checkout's build output and
verification artifacts; product-state mutations stay in the scratch.

## Entry-point coverage

| User entry point | Feature ID or disposition |
| --- | --- |
| `diffowl -V`, top-level and leaf `--help` | `cli-version-help` |
| Unknown commands and invalid option combinations | `cli-invalid-command` |
| Default `diffowl review` and `review --staged|--commit|--base` | Routed to the Codex or OpenCode map, or the [Claude](claude-code.md) / [Cursor](cursor-sdk.md) manual recipes, selected by `--backend` or preference |
| `diffowl init` model and project setup | `init-codex-setup`, `init-agent-path` |
| `diffowl backend|model|reasoning` view and set | `preference-select`, `preference-model-options`, `preference-preserve-policy` |
| `diffowl backend|model|reasoning --reset` | `preference-reset` |
| `diffowl hook install|status|uninstall` | `hook-install-status`, `hook-uninstall` |
| `diffowl agent-hook install --client claude` | `agent-hook-install-summary` |
| Claude backend selection and `review --backend claude` | Manual [Claude Code recipe](claude-code.md); no automated Claude controller surface |
| `diffowl server start|status|stop` | Routed to `opencode-server-owned-lifecycle` in the OpenCode map |
| `diffowl reports [--commit <ref>]` | Manual report lookup from a linked worktree. See the [findings recipe](findings.md). |
| `diffowl findings list|summary|show` | `findings-inspect` |
| `diffowl readiness [--base <ref>] [--format json]` | Manual [readiness recipe](readiness.md); `findings-inspect` supplies scratch setup only |
| `diffowl findings dismiss|defer|fix|reopen` | `finding-disposition` |
| `diffowl findings duplicates show|list|confirm|reject` | `finding-duplicate-disposition` |
| State migrations, retention, and linked-worktree storage | Manual [durable-state recipe](durable-state.md); no dedicated controller ID |
| Hidden `hook-run` and `hook-worker` | Manual background review journey using the configured provider; see [hook lifecycle](hook-lifecycle.md) |
| `diffowl cursor login/status/models` | [Cursor manual recipe](cursor-sdk.md); login writes the SDK credential store outside the scratch and requires explicit sign-in. |
| Same fixture through Codex, Claude, and Cursor backends | Manual [cross-client recipe](cross-client.md) |
| Native client handoff (Codex, Claude Code, Cursor) following installed AGENTS.md | Manual [cross-client recipe](cross-client.md) |
| Hidden `eval` | Excluded: the eval harness has its own corpus and gate verification surface |

A newly discovered CLI command without a row is a coverage gap. Name the gap and
use the manual evidence path rather than treating a nearby smoke test as coverage.

## Automation boundary

The controller drives version/help, invalid commands, preferences, the ordinary
Git-hook lifecycle, and empty findings inspection. Setup, agent hooks, finding
dispositions, and the Husky branch need manual driving. Inspect assertions for
the changed branch even when its feature ID has an automated driver.

## Proof and cleanup

- `control-diffowl run cli <feature-id>` captures actions and before/after state.
- Use `--dry-run` for hook, finding, setup, or preference mutations.
- `control-diffowl cli receipt --run <run-id> --json` reports automated evidence;
  manual journeys retain a separate assessment under the shared contract.
- Cleanup removes only the recorded scratch and retains evidence.

## Features

- [Version, help, and errors](version-and-errors.md): `cli-version-help`,
  `cli-invalid-command`.
- [Backend and model preferences](preferences.md): `preference-select`,
  `preference-model-options`, `preference-preserve-policy`, `preference-reset`.
- [Hook lifecycle](hook-lifecycle.md): `hook-install-status`, `hook-uninstall`,
  `agent-hook-install-summary`.
- [Findings](findings.md): `findings-inspect`, `finding-disposition`,
  `finding-duplicate-disposition`.
- [Interactive setup](init.md): `init-codex-setup`, `init-agent-path`.
- [Durable state](durable-state.md): migrations, retention, and worktree storage.
- [Readiness](readiness.md): committed coverage, lifecycle blockers, and read-only proof.
- [Cross-client](cross-client.md): one fixture across backends and live client handoff.
