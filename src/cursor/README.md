# Grok Build (Cursor SDK)

The opt-in `grok-build` backend uses `@cursor/sdk` 1.5.7. It does not invoke
`cursor-agent acp` or use the Cursor CLI credential store. Stored records and JSON
call it `cursor`, its first name, which also still works as input.

```sh
diffowl grok-build login
diffowl grok-build models
diffowl backend grok-build
diffowl model grok-4.7
diffowl review --staged
```

Login uses Cursor's browser flow to create a named 90-day SDK key. Alternatively,
set `CURSOR_API_KEY`. `grok-build status` reports the source without printing the key.
Reviews are billed to that account. The shared model selector checks exact IDs,
unique aliases, then stable model lines. The worker translates the selection and
reasoning preference into SDK parameters once per review. A validation retry
reuses the same agent and selection. `diffowl grok-build models` lists the reasoning
options available for each model.

## Execution

`executor.ts` builds DiffOwl's canonical prompt and owns the worker process, total
review deadline, cancellation, and temporary SDK store. It creates that store
outside the target repository and removes it after cleanup. The package ships
`dist/cursor-worker.js` alongside the CLI. The SDK remains an external dependency
so its platform assets and dynamic imports keep their published layout.

`worker.ts` uses the same `resolveReviewDocument` loop as OpenCode for validation
and repairs. Node IPC carries the prompt, eligible Git blobs, and SDK events
independently of SDK stdout or stderr. Usage is aggregated across attempts. The
effective model is recorded only when the SDK reports it.

Before accepting a result, the worker awaits SDK disposal. The parent waits for
process exit, rejects abnormal exits and unexpected surviving POSIX process-group
members, and compares repository snapshots. Cancellation has a bounded grace
period before process-tree termination. Windows uses `taskkill /T /F` while the
worker is still alive. A failed teardown cannot produce a successful review.

## Read-only policy and limits

- Default reviews allow `read`, `grep`, `glob`, and `ls` on a read-only SDK
  filesystem. The [shared file selector](../review/exploration.ts) reads the
  pinned Git index or commit and applies the same filters as Antigravity.
  The worker receives up to 8 MiB of distinct blobs at startup, with changed
  files first. It runs in the temporary store outside the repository.
- Shallow reviews use an empty filesystem and disable tools.
- Explicitly excluded: `shell`, `mcp`, `task`; no host MCP callbacks are supplied.
- `settingSources: []` disables ambient user/project settings and hooks. This is
  required: the feasibility test showed a project hook could write independently
  of the model's tool allowlist.
- Unexpected tool, task, or host-interaction events reject the review.
- SDK retries are disabled; DiffOwl owns review validation and the deadline.
- Other provider credentials and Node preload controls are filtered from the
  worker environment. The official SDK authentication inputs remain available.

The virtual filesystem limits native tool access. The SDK process still has
host and network access. The repository guard checks Git-visible changes,
HEAD, the index, and untracked file contents. It can miss ignored files and
transient writes. Live verification additionally hashes
the small fixture's ignored files. Active use of the target checkout during a
review can trigger the guard.

The SDK browser-login command uses the account's credential store outside any
disposable verification repository. Run it only when sign-in is intended. Offline
tests make no paid SDK calls: `executor.test.ts` uses a synthetic worker for the
process contract, and `worker.test.ts` bundles the real `worker.ts` with
a scripted agent and the installed SDK’s filesystem to exercise retry,
cancellation, tool policy, and disposal.
