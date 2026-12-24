# Review Output & Context

**Generated:** 2026-06-07
**Commit:** a9a51e5

Builds the review context from diffs, AST, and cross-references, then formats the finished review.

## Where to Look

| Task                                       | Location                              |
| ------------------------------------------ | ------------------------------------- |
| Change review text output                  | `formatter.ts`                        |
| Build review context (diff + files + refs) | `context.ts`                          |
| Render context into prompt markdown        | `context-render.ts`                   |
| Language detection and related tests       | `language.ts`, `related-tests.ts`     |
| Nearby lines and related source excerpts   | `nearby.ts`, `related-context.ts`     |
| Imports and changed declarations           | `ast/index.ts`, `ast/lezer.ts`        |
| Persistent TypeScript import index         | `impact.ts`, `ast/module-bindings.ts` |
| Hook log trimming                          | `retention.ts`                        |
| Review data types                          | `types.ts`                            |
| Review prompt construction                 | `prompt.ts`                           |
| Structured output validation and retries   | `document.ts`                         |
| Review cancellation errors                 | `errors.ts`                           |
| Pinned checkout the reviewer runs in       | `checkout.ts`                         |

## Conventions

- Context respects `include`/`exclude` globs and skips lockfiles.
- Changed file excerpts are capped at 12K chars and related tests at 6K. Up to four additional source or build excerpts can use 1,600 characters each. Default depth retains the complete collected diff. Shallow depth caps it at 12K. Git collection truncation still blocks complete coverage.
- Review input is limited to `REVIEW_INPUT_LIMIT_CHARS` (1,048,576, the Codex App Server's measured limit). `runReviewPipeline` gives the renderer that limit minus the measured prompt frame. Over budget, the renderer omits related files, then file copies, outlines and nearby lines, then AST symbol excerpts, then reference excerpts (largest first within each kind), and records each as an accepted degradation. If the diff and reference locations alone exceed the limit, the pipeline throws `ReviewInputTooLargeError` before calling the provider.
- The import index stores content-addressed module bindings under `.diffowl/impact`. Unchanged `.test` and `.spec` modules are left out as callers, because they usually outnumber production ones. It retains all discovered locations for up to eight selected terms, enriching at most eight distinct locations per term with source excerpts. The prompt lists each file/line once with all matching terms and indexed bindings.
- Commit-anchored reviews run the reviewer in a disposable detached worktree of the target commit. Coverage verification and the mutation guard read the directory the reviewer ran in: that worktree, or the author's checkout when the worktree could not be created and the review fell back with a warning. State stays in the project's `.diffowl`. The checkout says whether it is `disposable`; the pipeline passes that on as `disposableDirectory` so a backend that keeps per-directory state releases it before the worktree is removed. Git children state which of a commit hook's bindings they keep (`childEnvironment` in `src/git/environment.ts`). Creating and removing the review checkout, and guarding a live checkout, drop the index binding: through `GIT_INDEX_FILE`, `git worktree add` overwrites the author's index, and no reviewer process sees that index. Reading and guarding a disposable checkout go through `disposableCheckoutGit`, which binds Git to that checkout's own `.git` entry: an inherited `GIT_DIR` or a repository in a parent directory cannot answer for it, and a checkout that loses its entry fails verification. A live checkout's coverage and readiness reads keep the caller's environment unchanged.
- A review, its findings, final diagnostics, and coverage are saved in one transaction. A coverage row marks a published review; `report_path` is read only for reviews from before schema 8.

## Anti-Patterns

- `renderReviewContext` retains the complete collected diff and every reference location; file, symbol, and reference excerpts remain bounded. Do not restore location caps to reduce prompt size.
- `buildReferenceContexts` resolves only relative TypeScript imports. It does not follow `require()`, dynamic `import()`, or `tsconfig` path aliases.
- Keep the diff and file context for every language. An unregistered parser is expected. A registered parser failure blocks complete coverage. Only build the TypeScript import index for a review that includes a TypeScript module.
- Changing `MAX_*` limits without testing against real diffs can break prompt token budgets.
- `inspectReviewText` is the single review-document contract. Streaming stays `open` until the `FINAL_REVIEW_JSON` marker plus a closed JSON object; `looksLikeCompleteStructuredReview` is `inspect.kind !== "open"`. Finished views (`parseStructuredReview`, idle `ifFinished`) treat a missing marker as invalid. Invalid documents retry up to `SCHEMA_VALIDATION_MAX_ATTEMPTS` then throw; there is no drop-and-succeed path. Change prompt, parser, and detector together.
