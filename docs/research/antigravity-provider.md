# Antigravity as a DiffOwl review backend

Research checked December 16, 2026 against DiffOwl `ddc60a8`.

**Try a dedicated `antigravity` backend that runs the installed Google CLI
(`agy`) in headless mode.** Give Antigravity a complete review task and let
its own agent perform it. DiffOwl owns the review input, deadline, validation
and findings. Google owns sign-in and model access. The first experiment
should prove that Antigravity can review a disposable fixture without running
ambient hooks, starting external tools or modifying files. Keep the backend
experimental until that works.

[Google's terms, item 6](https://antigravity.google/terms/) and
[FAQ](https://antigravity.google/docs/faq/) explicitly permit the unmodified
CLI in headless mode, ACP clients and delegation from another harness.
They prohibit taking Antigravity credentials outside the runtime, using it
as a raw inference proxy, or pooling individual entitlements. A direct
Gemini integration would be a separate product choice. The
[Antigravity SDK](https://antigravity.google/docs/sdk/authentication/)
documents API keys, Cloud credentials and local inference, with no documented
path to reuse a personal CLI login.

Keep this opt-in. The CLI sends review content to the service. Account,
model and organization policies govern how that content is used and
retained ([terms, items 3–5](https://antigravity.google/terms/)).

## What to borrow

- **[Paseo v0.21.5](https://github.com/getpaseo/paseo/blob/v0.21.5/public-docs/supported-providers/antigravity.md#L9-L32)**
  has the simplest authentication boundary. Users sign in directly in their
  terminal, then Paseo starts `agy acp` with the existing login. Skip its
  [full-access default](https://github.com/getpaseo/paseo/blob/v0.21.5/plugins/antigravity-provider/server/provider.ts#L248-L285).
- **[T3 Code v0.1.16](https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/server/src/textGeneration/AntigravityTextGeneration.ts#L71-L105)**
  checks for global hooks and MCP servers before starting its one-shot ACP
  helper. It uses a temporary directory, rejects tool and input requests,
  bounds output and [checks for unexpected files](https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/server/src/textGeneration/AntigravityTextGeneration.ts#L145-L335).
  Its [separate profile and optional login-code relay](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/providers-antigravity.md#L3-L30)
  are unnecessary for DiffOwl.
- **[Plannotator v0.29.37](https://github.com/backnotprop/plannotator/blob/v0.29.37/packages/server/acp-review.ts#L1-L61)**
  is the closest review-specific example. It runs one ACP process per job,
  sets model and effort, sends one review prompt, restricts client requests
  and stops the process group. Its authors explicitly distinguish permissions
  the client sees from actions the agent can run on its own.

## Why headless first

[Headless mode](https://antigravity.google/docs/cli/headless/) supports
native JSON Schema output, progress events and prompts over stdin. That
matches [DiffOwl's Claude executor](../../src/claude/executor.ts).
[ACP](https://antigravity.google/docs/ide/extensions/acp/) offers session
management, model options and permission callbacks, useful for interactive
clients. I found no documented ACP equivalent of `--json-schema`
([upstream request](https://github.com/google-antigravity/antigravity-cli/issues/1862)).
ACP would need the existing marker-based review parser or another verified
output contract. Switching protocols alone would leave the isolation problem.

**Proposed first trial** once implemented. Use a synthetic staged change
in a disposable repository. Replace the example model with a slug from
`agy models`. Explicit flags bypass [automatic selection](../../src/effective-config.ts).
Shallow depth requests a context-only review. The adapter must independently
disable tools for this test.

```sh
agy                    # Sign in directly with Google if needed
agy models
diffowl review --staged --depth shallow --backend antigravity --model gemini-4-neon-high
```

1. Discover the same executable for version checks and execution. Preserve
   the [CLI's native sign-in](https://antigravity.google/docs/install/?tab=cli)
   with a narrow environment. Exclude API keys, endpoint overrides and other
   provider credentials. Never read credential files, relay login codes or
   switch billing methods on failure. Use `agy login --status` where available
   ([added in 1.5.28](https://antigravity.google/docs/changelog/?tab=cli)).
   For older versions direct signed-out users to interactive `agy`.
2. Run one process per attempt with `--input-format stream-json`,
   `--output-format stream-json`, `--json-schema`, `--disable-slash-commands`,
   `--model` and a bounded `--print-timeout`. Send one
   `{"event":"user","message":{"content":"…"}}` line on stdin and close it.
   Keep the diff out of argv. Use the trusted system prompt as the body of a
   DiffOwl-controlled [custom agent](https://antigravity.google/docs/subagents/)
   selected with `--agent`. Verify that it actually loads. Forward `--effort`
   only for supported combinations and reject invalid selections.
3. Require a matching `init` and terminal `result`, stable conversation ID,
   `SUCCESS`, clean exit and no forbidden activity. Check
   `result.structured_output` against
   [the shared schema and validator](../../src/review/document.ts). Use
   `decideReviewAttempt` in native JSON mode for malformed documents only,
   retaining original context and validation feedback for up to three total
   attempts. One deadline covers all attempts. Bound cancellation and process
   cleanup. Check [repository state](../../src/codex/repository-guard.ts)
   after shutdown, including on failure.
4. Save the conversation ID as the session ID. Treat the requested model and
   observed model separately. Leave the effective model unknown if all we
   have is the requested override. Use terminal usage once per process.
   [DiffOwl's usage type](../../src/review/usage.ts) requires cache writes,
   which Google's example omits. Leave incomplete usage unset. Check whether
   the totals already include thinking and cached tokens.

## What could block shipping

[Headless mode](https://antigravity.google/docs/cli/headless/) can default to
`auto`, and a denied action can still finish with exit zero.
[Plan mode](https://antigravity.google/docs/cli/modes/) adds planning
instructions. [Paseo observed](https://github.com/getpaseo/paseo/blob/v0.21.5/plugins/antigravity-provider/server/provider.ts#L43-L65)
that approved edits still ran. [Terminal sandboxing](https://antigravity.google/docs/cli/reference/)
can be unavailable. An ACP client only sees operations for which the CLI
requests permission. Upstream reports describe
[workspace hooks and MCP starting in headless mode](https://github.com/google-antigravity/antigravity-cli/issues/2076)
and [commands running without an ACP callback](https://github.com/google-antigravity/antigravity-cli/issues/2339).
These reports concern specific versions. I did not reproduce them locally.

- Start in a fresh directory outside the checkout. Keep the checkout out of
  `--add-dir` because [customization discovery](https://antigravity.google/docs/customization-discovery/?tab=cli)
  includes added roots. Use a DiffOwl-owned agent with an explicit tool
  list and [inheritance settings](https://antigravity.google/docs/build-plugins/)
  `inheritCustomizations: false` and `inheritMcp: false`. Combine this with
  session-scoped [deny rules](https://antigravity.google/docs/permissions/)
  for commands, writes, URLs and MCP. Reject profiles where global
  [hooks](https://antigravity.google/docs/hooks/), [MCP](https://antigravity.google/docs/mcp/)
  or plugins could run before restrictions take effect. Never edit the
  user's settings or mark the reviewed repository trusted.
- Begin with a synthetic, context-only review. For the
  [default depth](../../src/review/prompt.ts), prove targeted reads and
  searches work against an isolated source snapshot with executable
  customizations excluded. Never silently downgrade to shallow review.
  Fail closed if safe exploration cannot be established. Stream inspection
  and Git snapshots can detect violations after the fact.
- Test with harmless sentinels for hook and MCP startup, outside reads,
  writes including ignored files, shell, network and subagents. Verify
  missing login, invalid model, schema repair, input size limits, cancellation,
  descendant cleanup, session retention and a persisted finding in a
  disposable repository. Keep live model tests opt-in.

## DiffOwl integration points

Extend [backend and model validation](../../src/review/backend-selection.ts),
[preference ordering](../../src/review-preference.ts), [runtime discovery](../../src/review/runtime.ts),
[executor selection](../../src/review/executor.ts), [CLI help and prompts](../../src/cli.ts)
and [failure guidance](../../src/review/guidance.ts). Exercise automatic
[reviewer selection](../../src/reviewers.ts) by model family. A single
[Antigravity catalog](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/providers-antigravity.md#L31-L38)
can offer several families. [Migration 007](../../src/state/migrations/007-review-runtime-and-migration-identity.ts)
already stores the backend as text. Verify a round trip via the
[execution repository](../../src/state/repositories/review-executions.ts)
before considering a migration.

## Local evidence

On macOS, `agy` initially reported 1.5.25 and later 1.5.32 during the probes.
No explicit update command ran. Google documents a
[background updater](https://antigravity.google/docs/cli/troubleshooting/).
Set `AGY_CLI_DISABLE_AUTO_UPDATE=true` in the test child to avoid version drift.

- Both versions answered ACP `initialize`. In a disposable, signed-out home,
  1.5.32 returned `-32000` for `session/new` even though the server exited
  zero. Signed-out headless mode emitted an `ERROR` result with no `init`
  and exited one. Handle these errors before requiring a success envelope.
- With a synthetic home and workspace on 1.5.32, `agy agents` listed the
  global fixture. It listed the workspace fixture only after the disposable
  settings included the directory in `trustedWorkspaces`. Listing agents
  alone cannot establish which tools a headless turn will receive.
- With an isolated sign-in, 1.5.32 loaded a [custom agent](https://antigravity.google/docs/subagents/)
  when the session trusted only its temporary workspace. The `init` event
  identified the selected agent. An unknown name failed before a turn began.
  A synthetic probe returned a codeword supplied only in the agent body.
  With default components excluded and no tools, the response was plain
  text. Adding only `finish` produced the schema-conforming result.
  The CLI advertised the same broad tool catalog in both cases, so the
  adapter also denies actions and checks the event stream and filesystem.
