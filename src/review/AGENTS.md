# Review Output & Context

**Generated:** 2026-06-07
**Commit:** a9a51e5

Builds the review context from diffs, AST, and cross-references, then renders and persists markdown reports.

## Where to Look

| Task                                       | Location                              |
| ------------------------------------------ | ------------------------------------- |
| Change report markdown format              | `formatter.ts`                        |
| Build review context (diff + files + refs) | `context.ts`                          |
| Render context into prompt markdown        | `context-render.ts`                   |
| TypeScript AST symbol extraction           | `ast/index.ts`, `ast/typescript.ts`   |
| Persistent TypeScript import index         | `impact.ts`, `ast/module-bindings.ts` |
| Hook log trimming                          | `retention.ts`                        |
| Review data types                          | `types.ts`                            |
| Review prompt construction                 | `prompt.ts`                           |
| Structured output validation and retries   | `document.ts`                         |
| Review cancellation errors                 | `errors.ts`                           |

## Conventions

- Context respects `include`/`exclude` globs and skips lockfiles.
- Changed file excerpts are capped at 12K chars and related files at 6K. Default depth retains the complete collected diff; shallow depth caps it at 12K. Git collection truncation still blocks complete coverage.
- The rendered context has a 1,000,000-char budget, below Codex App Server's 1,048,576-char turn input limit. Over budget, the renderer omits related test files, then full-file copies, then AST symbol excerpts (largest first) and records each as an accepted degradation. It never shortens the diff or reference inventory.
- The import index stores content-addressed module bindings under `.diffowl/impact`. It retains all discovered locations for up to eight selected terms, enriching at most eight distinct locations per term with source excerpts. The prompt lists each file/line once with all matching terms and indexed bindings.
- Reports written to `.diffowl/reviews/review-{ISO}-{uuid8}.md` (no `latest.md` copy).
- Report timestamps: `ISOString().replace(/[:.]/g, "-")`.

## Anti-Patterns

- `renderReviewContext` retains the complete collected diff and reference inventory; file and symbol excerpts remain bounded. Do not restore location caps to reduce prompt size.
- `buildReferenceContexts` resolves only relative TypeScript imports. It does not follow `require()`, dynamic `import()`, or `tsconfig` path aliases.
- TypeScript parsing is best-effort. If the parser is unavailable, reviews keep diff and file context but omit import references.
- Changing `MAX_*` limits without testing against real diffs can break prompt token budgets.
- `inspectReviewText` is the single review-document contract. Streaming stays `open` until the `FINAL_REVIEW_JSON` marker plus a closed JSON object; `looksLikeCompleteStructuredReview` is `inspect.kind !== "open"`. Finished views (`parseStructuredReview`, idle `ifFinished`) treat a missing marker as invalid. Invalid documents retry up to `SCHEMA_VALIDATION_MAX_ATTEMPTS` then throw; there is no drop-and-succeed path. Change prompt, parser, and detector together.
