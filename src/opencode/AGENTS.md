# OpenCode SDK Integration

**Generated:** 2026-06-07
**Commit:** a9a51e5

Manages the OpenCode server lifecycle and SSE session streaming for the review backend.

## Where to Look

| Task                                                    | Location                                           |
| ------------------------------------------------------- | -------------------------------------------------- |
| Run a review end-to-end                                 | `review.ts`, `client.ts` (v1), `v2-review.ts` (v2) |
| Spawn / stop / health-check server                      | `server.ts`                                        |
| Use shared review prompt/document contracts             | `../review/prompt.ts`, `../review/document.ts`     |
| Timeout / settlement / reconciliation logic             | `settlement.ts` (v1), `v2-review.ts` (v2)          |
| Tool policy (read/search only) and permission rejection | `tools.ts`, `v2-server.ts`                         |
| Model metadata / reasoning variant resolution           | `model-catalog.ts`, `client.ts`, `v2-models.ts`    |

## Conventions

- Server is detached (`stdio: "ignore"`, `unref()`). PID tracked in `.diffowl/server.pid`.
- Wrap v1 requests with `withOpenCodeDiagnostics` for structured error messages.
- SSE events filtered by `sessionId`; permission requests auto-rejected.
- The server keeps one instance per `directory` (MCP processes, watchers) until v1 instance disposal or v2 location eviction. Reviews of the project directory share one; the executor disposes the instance of a `disposableDirectory` review checkout when the review ends, while the directory still exists. Disposing after the directory is removed succeeds but releases nothing.
- Agent must emit `FINAL_REVIEW_JSON` followed by a single JSON object. No markdown fences.

## Anti-Patterns

- Shared prompt and structured-document behavior belongs to `src/review/prompt.ts` and `src/review/document.ts`; OpenCode owns only backend transport and settlement integration. Preserve those contracts exactly when changing the adapter.
- Never increase tool permissions beyond `glob`, `grep`, `read` for default depth. Deeper tool access is rejected via `replyToPermissionRequest`.
- `resolveReasoningVariant` queries provider metadata but silently ignores failures (advisory only). Do not rely on it for correctness.
- `extractSessionId` / `extractSessionError` do deep defensive type narrowing on OpenCode payloads. Missing a new payload shape causes opaque failures.
- Verify the socket owner on every new connection. Credentials and automatic restarts also require the installed executable. Windows uses `netstat`, a PowerShell helper that stays running (`windows-owner.ts`), and the native binary shipped by the current npm packages. Reuse the helper process, never its answers: a cached owner would let a replaced listener inherit trust. Compare SIDs, not account names, because console tools can print two names alike.
