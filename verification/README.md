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
