# Review verification

## Publication and cancellation

A provider can finish after cancellation. Opening SQLite also yields control to the event loop. Cancellation must win until the synchronous publication transaction starts. Otherwise a cancelled review could grant readiness coverage.

[ReviewPublication.tla](ReviewPublication.tla) models one journaled execution. `Return` and `Reject` correspond to the executor in [runReviewInCheckout](../src/review/run.ts). `Publish` corresponds to the abort check and synchronous transaction in [persistReviewOutput](../src/state/persist.ts). An abort is permanent. A retry has its own execution ID. The model excludes process crashes, disk failures and provider internals.

Run with Java and [TLC 1.7.4](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4). Set `TLA2TOOLS` to the downloaded `tla2tools.jar`.

```sh
(cd verification && java -cp "$TLA2TOOLS" tlc2.TLC -metadir "$(mktemp -d)" ReviewPublication)
pnpm exec vitest run src/review/readiness.test.ts -t 'late success'
```

TLC checks that every published review completed, cancellation precludes publication, and the modeled execution cannot deadlock. The replay exercises both cancellation windows in disposable Git repositories with a controlled provider and real SQLite. It checks for one cancelled execution, no review row, and no readiness proof. Recheck the mapping when either await or the transaction boundary changes.

## OpenCode 2 transport

On macOS or Linux with OpenCode 2 on PATH, run the following from the repository root. The cancellation check needs POSIX `SIGINT` delivery. On Windows, [Node terminates the child immediately](https://nodejs.org/docs/latest-v22.x/api/process.html#signal-events), before the CLI can interrupt the review.

```sh
pnpm run build
node verification/opencode-v2.mjs
```

This check starts the installed server in a temporary profile, reviews synthetic commits and serves model responses from a loopback HTTP fixture. It checks the selected model, the tools offered at each depth, a schema repair, interruption during a live request, the execution journal, Git cleanup and server shutdown. The interrupted response must close within 10 seconds while the server is still running. It requires no provider account. It does not measure model quality.
