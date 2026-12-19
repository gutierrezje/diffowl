# Simpler review orchestration for DiffOwl

Research and proposal, December 16, 2026. Checked against DiffOwl `3c51c81`.

**Choose one reviewer offline. Let the selected adapter resolve the model
and execute the review.** Keep the [review pipeline](../../src/review/run.ts)
and [assigned executor](../../src/review/types.ts). Aim to add Antigravity
without changing the router or pipeline, and to upgrade OpenCode without
introducing another backend name.

For example, with `codex:luna claude:haiku` and an Anthropic author,
preview should pick `codex:luna` without launching anything. On a real
review only Codex should look up Luna. A release of Sol should have no
effect on that choice ([#268](https://github.com/gutierrezje/diffowl/issues/268)).

```text
                        ┌─ preview → configured backend:model and reason
choose reviewer offline ┤
                        └─ review or hook → check for skips → capture context
                                                     ↓
                                     execute with one selected adapter
                                                     ↓
                                      save review and reconcile findings
```

## Where the current design breaks

**Three of 16 previews selected the author's own family** despite a
cross-family option. Three more picked the intended model only because
it came first. I built the CLI from source and ran both list orders in
disposable Git repositories with `DIFFOWL_MODEL` unset. Each cell shows
the choice and reason from `reviewers --author <family> --format json`.

| Configured choices, in order      | OpenAI author          | Anthropic author      |
| --------------------------------- | ---------------------- | --------------------- |
| `codex:astra claude:fable`        | Astra · same-family    | Astra · cross-family  |
| `claude:fable codex:astra`        | Fable · family-unknown | Astra · cross-family  |
| `codex:luna claude:haiku`         | Haiku · cross-family   | Luna · family-unknown |
| `claude:haiku codex:luna`         | Haiku · cross-family   | Haiku · same-family   |
| `codex:sol claude:sonnet`         | Sonnet · cross-family  | Sol · family-unknown  |
| `claude:sonnet codex:sol`         | Sonnet · cross-family  | Sonnet · same-family  |
| `codex:gpt-6.2-astra claude:opus` | Opus · cross-family    | Astra · cross-family  |
| `claude:opus codex:gpt-6.2-astra` | Opus · cross-family    | Astra · cross-family  |

The [router](../../src/reviewers.ts) looks only at the model string.
It recognizes Astra but misses Luna, Sol and even Fable, a
[native Claude alias](https://code.claude.com/docs/en/model-config#model-aliases).
It then falls back to the first entry.

I reproduced two cases through `review --base HEAD^` and the `hook-run`
queue with the repository's [Codex](../../src/codex/fixtures/mock-codex-cli.mjs)
and [Claude](../../src/claude/fixtures/mock-claude.mjs) fixtures.
The four SQLite `review_executions` rows confirmed both paths requested
Astra for OpenAI-authored work and Haiku for Anthropic-authored work.
The providers were simulated. These cases target the aliases in question.

## What other orchestrators do

- **Roborev** uses a small
  [agent interface](https://github.com/kenn-io/roborev/blob/5d263d9053542d9461d49c1ae8d784695f9a4732/internal/agent/agent.go#L97-L124)
  to run a review. Its
  [OpenCode adapter](https://github.com/kenn-io/roborev/blob/5d263d9053542d9461d49c1ae8d784695f9a4732/internal/agent/opencode.go#L86-L133)
  pipes the prompt to a CLI and parses JSON events. Its
  [Antigravity path](https://github.com/kenn-io/roborev/blob/5d263d9053542d9461d49c1ae8d784695f9a4732/internal/agent/gemini.go#L146-L187)
  checks whether the installed version honors model selection and structured
  output. Keep those checks local. Skip Roborev’s
  [automatic fallback to another installed agent](https://github.com/kenn-io/roborev/blob/5d263d9053542d9461d49c1ae8d784695f9a4732/internal/agent/agent.go#L298-L350).
  A missing reviewer should never redirect a private diff.

- **Agent Orchestrator** separates
  [discovery](https://github.com/OrchestratorInc/agent-orchestrator/blob/6675d142b2e654903b0e96ed076eed42009af6f3/backend/internal/ports/agent.go#L600-L626)
  from [launch](https://github.com/OrchestratorInc/agent-orchestrator/blob/6675d142b2e654903b0e96ed076eed42009af6f3/backend/internal/ports/agent.go#L234-L260).
  Its [catalog](https://github.com/OrchestratorInc/agent-orchestrator/blob/6675d142b2e654903b0e96ed076eed42009af6f3/backend/internal/ports/agent.go#L513-L528)
  distinguishes models available to browse from those the runtime reports
  as runnable. Use the latter for alias resolution.

- **T3 Code** keeps OpenCode v1 and v2 behind
  [one driver](https://github.com/pingdotgg/t3code/blob/a065939536d9232bc199ec1bbdb43aa1a1c047b4/packages/provider-opencode/src/server/driver.ts#L155-L213).
  Its
  [v2 catalog reader](https://github.com/pingdotgg/t3code/blob/a065939536d9232bc199ec1bbdb43aa1a1c047b4/packages/provider-opencode/src/server/openCode2Catalog.ts#L19-L49)
  retains provider ID, family, release time and deprecation status. Its
  [one-shot v2 helper](https://github.com/pingdotgg/t3code/blob/a065939536d9232bc199ec1bbdb43aa1a1c047b4/packages/provider-opencode/src/server/v2/textGeneration.ts#L84-L159)
  subscribes before sending the prompt, filters by session and distinguishes
  execution success, failure, interruption and a lost stream. A complete
  JSON document alone cannot prove successful execution.

## The smallest interface

The [preview](../../src/cli.ts) and [effective config](../../src/effective-config.ts)
already call `selectReviewer`. Keep it pure. Pass the whole candidate to
family recognition and share the rule for bypassing automatic selection
when a backend or model override is present. Keep preview, list and reset
usable without a manual model or a running provider.

After loading preferences and project policy, the proposed call site is
three lines.

```ts
const assignment = createSingleReviewAssignment(selection, reasoning);
const executor = createSelectedReviewExecutor(assignment);
return runReviewPipeline({ ...input, executor });
```

Constructing the executor validates the choice locally. Only `execute`
may contact the selected runtime during review. The
pipeline can read `executor.assignment` for skipped reviews, start the
execution journal before context capture and record failures even when
model resolution fails. First-run interactive setup is separate and can
still [query a model picker](../../src/opencode/models.ts).

### What this removes

- Replace the CLI's `createExecutor: () => executor` override and the
  pipeline's implicit legacy OpenCode factory with the bound executor
  above. Keep the default in preference selection. Bind the explicit
  [eval](../../src/eval/runner.ts) choice once for both baseline and
  pipeline reviews. Neither should route by author.
- Remove the parallel model and reasoning inputs in
  [runtime config](../../src/review/runtime-config.ts). Today
  [OpenCode](../../src/opencode/client.ts) reads `config.model` while
  [the other factories](../../src/review/executor.ts) read
  `selection.requestedModel`. The assignment owns both choices.
- Use a static table of built-in backends to replace repeated lists in
  [validation](../../src/review/backend-selection.ts), [preferences](../../src/review-preference.ts),
  [discovery](../../src/review/runtime.ts), CLI help and dispatch. Keep
  labels, examples, syntax and family recognition available offline.
  Load the adapter lazily for version checks, execution and
  [failure guidance](../../src/review/guidance.ts). Give it one way to
  find its executable. Today [Codex discovery](../../src/codex/runtime.ts)
  ignores the executable override used by execution. Keep the user's
  reviewer order independent of the table.

The pipeline owns checkout, context, journaling, filtering and storage.
The adapter owns authentication, tool restrictions, protocol and shutdown.
A shared `open → prompt → close` interface would make every caller manage
the difference between a [Codex thread](../../src/codex/README.md), a
[Cursor worker](../../src/cursor/README.md) and a [Claude process per
attempt](../../src/claude/README.md). Keep one `execute` call and share
[prompt construction](../../src/review/prompt.ts) and
[validation decisions](../../src/review/document.ts) across adapters.

## How aliases fit

**Family decides who reviews. Model line decides what can float.** Luna
and Sol both count as OpenAI. A request for Luna can only advance within
Luna. Recognize model names, native aliases and reliable provider namespaces
offline. Use a backend-wide family for new short names only where the
adapter guarantees one. An opaque name on a multi-family backend stays
unknown. Preserve the current fallback and warning. Keep author detection
separate ([#266](https://github.com/gutierrezje/diffowl/issues/266)).

Two catalog-only probes from temporary directories illustrate why each
adapter needs to interpret its own names. Neither sent a review prompt.

- **Codex CLI 0.177.3** returned `gpt-5.6-luna`, `gpt-6-luna` and higher
  version numbers for Sol and Astra from App Server
  [`model/list`](https://developers.openai.com/codex/app-server/) with
  hidden entries excluded. Entries lacked release dates and stability
  fields. For recognized stable `gpt-<version>-<line>` IDs, compare numeric
  version components within the exact line. Reject ambiguous suffixes.
- **Antigravity CLI 1.5.32** listed `gemini-4-neon-high` and
  `claude-opus-5-5-high` plus other effort levels in `agy models`. These
  route as Google and Anthropic respectively. Preserve the full slug.
  A bare line with multiple effort choices needs disambiguation.

Save and preview the user's string. Pass through explicit IDs and native
aliases. Resolve all other supported floating names **once per execution**
using the selected account's catalog before sending review content. If
there is no unique newest stable match, stop with guidance to pin an ID.
Do not try the next reviewer. In particular, preserve the provider prefix
on OpenCode choices and never scan other providers to resolve a short name.

For Codex, use only visible entries (`includeHidden: false` on every
page) for floating names, both for save-time warnings and at execution.
Keep the [existing lookup](../../src/codex/model-availability.ts) with
`includeHidden: true` for exact pins. Test both paths with a fixture
where Luna 6 is visible and 6.1 is hidden. The alias should select 6
while a pin to 6.1 should stay at 6.1.

Resolve the alias on the [existing connection](../../src/codex/review-runner.ts)
even without a reasoning override. Use the result for effort checks,
`thread/start` and every `turn/start`, including schema repairs.
The [journal](../../src/state/repositories/review-executions.ts) keeps the
original `requestedModel`. The sent value stays local to the adapter.
Only provider evidence can populate [`effectiveModel`](../../src/output/json.ts).

A later [hook retry](../../src/git/hooks.ts) starts a new execution.
It retains the queued author and model override, reads current clone
preferences and may resolve a newer floating version. Keep
[#269](https://github.com/gutierrezje/diffowl/issues/269) limited to
storage. Test older pinned hooks against the new preferences and the
strict backend enum used to read execution rows.

## The two upcoming adapters

### OpenCode 2

Use [`@opencode/client`](https://opencode.ai/docs/build/client/)
behind `opencode`. The [migration guide](https://opencode.ai/docs/migrate-v1/)
requires a new server contract. Keep [server settings](../reference.md)
and detect the connected server's version inside the adapter. The local
CLI reported 1.19.6, so keep v1 working during the transition.

Why keep a client? [`opencode run`](https://opencode.ai/docs/cli/commands/#run)
can target a server, but its [session creation](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/cli/src/session-target.ts#L62-L73)
omits per-session permissions and its [JSON step start](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/cli/src/run/noninteractive.ts#L499-L510)
omits the model ID. The client exposes
[per-session permissions, model and variant](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/client/src/promise/generated/types.ts#L3969-L3983),
[catalog metadata](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/client/src/promise/generated/types.ts#L2775-L2796)
and [assistant model evidence](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/client/src/promise/generated/types.ts#L3265-L3283).

1. Prove a [DiffOwl-controlled agent](https://opencode.ai/docs/agents/)
   can enforce the system prompt and [read-only policy](../../src/opencode/tools.ts)
   despite project configuration. The [v2 prompt](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/client/src/promise/generated/types.ts#L4030-L4060)
   has no v1-style system or tools fields.
2. Leave the [v1 race between streamed text and polling](../../src/opencode/settlement.ts)
   in v1. Start consuming events before submitting. Use them for progress,
   permission rejection and completion signals. [Submission queues a message](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/protocol/src/groups/session.ts#L383-L412).
   Read back that prompt's assistant output and require its first stored
   [idle outcome](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/cli/src/run/noninteractive.ts#L313-L359)
   to be successful before validating the document. Fail closed if the
   outcome cannot be established.
3. [Cancel undelivered prompts and interrupt active work](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/cli/src/run/noninteractive.ts#L258-L285).
   Test rejected prompts and early cancellation ([#230](https://github.com/gutierrezje/diffowl/issues/230)).
   Verify [scoped location eviction](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/protocol/src/groups/debug.ts#L43-L67)
   before deleting a disposable worktree. It is a debug endpoint, so check
   support and verify another concurrent review remains unaffected.

### Antigravity

Follow the [existing trial](antigravity-provider.md)
for [#270](https://github.com/gutierrezje/diffowl/issues/270). Use the
installed [headless CLI](https://antigravity.google/docs/cli/headless/)
with stdin, streaming JSON and native schema output. Prove a synthetic
shallow review runs without tools, hooks, plugins, MCP or writes before
testing isolated read/search at default depth. Refuse unsupported depth.
Share the [Claude](../../src/claude/executor.ts) subprocess and repair
logic only where both implementations match. Keep stream validation and
permissions local. [ACP](https://agentclientprotocol.com/protocol/v1/prompt-turn)
standardizes interactive turns, but would still leave DiffOwl responsible
for these checks and for recovering a valid review document.

## Where to start

1. Fix offline family recognition first. Test both list orders through
   preview, direct review and queued retry, including explicit overrides.
2. Pass the bound executor to the pipeline. Test that preview and skipped
   execution never trigger resolution. Use Codex for the first catalog
   resolver and Claude for native aliases. Exercise a new line, a newer
   sibling, an unavailable release, a tie and a pin.
3. Port OpenCode and add Antigravity independently. Give each execution
   one deadline across setup, resolution and bounded document repair.
   Verify shutdown, persisted model evidence and findings in disposable
   repositories. Live review, isolation and cancellation on both new
   implementations remain unverified.
