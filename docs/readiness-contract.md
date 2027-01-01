# Review readiness, version 1

Status: accepted on 2026-09-19. Tracks #96, #91, and #90. This document describes a local readiness
proof, not GitHub approval or permission to merge.

## Question and boundary

For this exact resolved base, merge base, committed HEAD, and review policy, is
there complete compatible review coverage with no unhandled actionable findings?

`diffowl readiness [--base <ref>] [--format text|json]` answers without starting a
review, loading a model runtime, contacting a forge, changing findings, cleaning
runtime files, creating state, or migrating a database. It does not report a
cached readiness flag. The shared application service owns the calculation;
terminal and JSON output project the same result.

The base defaults to the same local default-branch resolution used by branch
reviews. Explicit refs resolve once to immutable commit IDs. No fetch occurs.
A proof names one resolved base, so query again after the base moves. An earlier
review [can still cover the branch](#reviews-that-survive-a-rewrite-or-a-base-move).
A readiness query on an unborn branch is an operational error.

## Coverage policy

A complete successful branch review is a checkpoint. Exact commit reviews can
extend it through a contiguous first-parent chain, provided each repair is
compatible with the checkpoint's review policy. Every intervening commit must
be covered.

Status: accepted on 2026-12-01. Tracks #242; narrows the first-parent merge
scope chosen in #165/#169 and one forced-full-review case in Plan 030.

A two-parent merge commit's review covers only what the merge itself changed:
the diff from Git's automatic merge of its parents to the commit, which holds
conflict resolutions and edits no parent made. Coverage treats each merge on
the first-parent chain by its second parent:

- A merge of base history (the second parent is an ancestor of the resolved
  base) is covered by an exact review of the merge commit. It needs no review
  when the automatic merge equals the commit, because the merge changed
  nothing.
- A merge of other history cannot be covered by a commit review, because that
  review omits the incoming changes. Only a branch checkpoint at or after the
  merge covers it.
- An octopus merge keeps first-parent review scope.

A clean merge's review no longer examines how the two sides combine. Changes
that merge without textual conflict can still conflict semantically, for
example a test fixture from one side that lacks a field the other side made
required. CI and type checking cover that gap for now; impact closure (Plan 030,
#160) is the intended answer.

### Reviews that survive a rewrite or a base move

A branch review covers a change, not only the commit that held it. After an
amend, rebase, squash, or base move, readiness checks whether the branch still
makes exactly the change that the review read. For each commit on the branch's
first-parent chain, it merges that change onto the commit's merge base with the
current base, as a rebase would. The review covers the commit when all of these are
true:

- The merge has no conflict in an accepted file.
- The merged files equal the commit's files, including file modes.
- The change is not empty.
- The merge brings no other file into scope, such as an excluded file that the base
  renamed to an accepted name.

Only files that the review policy accepts count, so a lockfile can differ or
conflict. The review must be finished and verified, and must have run under the
current policy. It becomes the checkpoint at the newest commit where this holds,
and later commits need coverage as usual. A review whose commit is still in the
history also covers that commit when it started at the merge base of that commit
and the current base.

A review also stops covering the branch when it could hide a problem:

- A finding was fixed after the review, and the branch lacks the fix. Undoing a fix
  can return the branch to what the review read, while the state still says fixed.
  The branch has the fix when the recorded commit's whole change, in every file, is
  part of the branch at the covered commit or after it, or when the review read it.
  A fix whose record names no full commit ID counts as missing, and so does a fix
  commit that was edited afterwards or that Git has deleted.
- An earlier version of the branch has an unanswered finding, a concern without an
  ID, or a later review that did not finish, and nothing on the branch now shows it.
  A squash can cause this, and so can a base that edits the flagged code or that
  now contains part of the branch.

The diagnostic then says why, and one new branch review settles it. Problems that
the branch still shows block as usual, whichever version they were reported on: an
amend or rebase does not answer them.

Anything else needs a new branch review: an edit made during the rewrite, a
resolved conflict, or a review that started partway through the branch. So does
a base that already contains part of the reviewed change in another form.

`coverage.replayed_from` gives the base, merge base, and head commit that the
checkpoint read. It is present when the base or merge base has changed since, or
when that head has left the history. If the base or merge base changed, that review
did not read the newer base code, which is the same gap as after a clean merge of
the base.

While a review covers a branch that was rewritten or whose base moved, unfinished
and queued reviews of replaced commits count too, if the branch still has a commit
that makes the same whole change. A later review of that commit counts as the retry.
When a newer review reaches as far as an older one, only the newer one counts.

A review that read the branch exactly as it is, from the current merge base to a
commit in its history, always counts and comes before any other. When it reaches as
far as they do, attempts at other versions of the branch, or at another branch with
the same change, do not matter.

Limits:

- Commit reviews do not carry over. A repair that was reviewed on its own needs a
  review again after a rebase, unless a later branch review includes it.
- Git must still have the reviewed commits, and their diff's base.
- Git 2.40 or later is needed to compare changes that start at different merge bases,
  as after a rebase or base move. With an older Git, readiness asks for a new branch
  review and says why. Rewrites that keep the merge base usually work with any
  supported Git.
- A fix counts as present while the branch or its base has the recorded commit's
  change. If the base fixed the cause in another file and later takes that back,
  readiness does not notice.
- A fix that another branch records can ask for one new review here, when this
  branch adds the same quoted code to the same file.
- A failed review of a clean merge of the base can block after a rebase drops that
  merge. Retry it or review the branch.

When no chain is complete, report the compatible chain with the fewest uncovered
commits so the next action does not request already covered work.
Staged
reviews and isolated commit reviews cannot establish a branch checkpoint.

Coverage records must establish the reviewed input and effective review policy;
older reviews without sufficient evidence remain inspectable but cannot prove
readiness. Policy identity includes review scope, rules, confidence filtering,
context depth, and the review-contract version. Transport, model choice,
credentials, local server ports, retention, verbosity, and presentation flags do
not enter the provider-neutral readiness domain.

Provider execution success alone is insufficient: a canonical review must have
been durably published, have accountable findings, and have acceptable input
evidence. A failed, timed-out, cancelled, malformed, or incompletely persisted
attempt cannot establish coverage.

When the file filters exclude every path in a complete, nonempty committed
diff, DiffOwl publishes an `all-files-excluded` review without starting a
provider. The review can serve as a branch checkpoint or cover an exact repair
under the same policy. A truncated diff cannot prove that every path was
excluded. Reviews skipped with `empty-diff` or `documentation-only` provide
no coverage.

Review policy version 17 reviews test files by default. DiffOwl reads the
`exclude` list that earlier versions generated as the current default, both in
the working tree and at the merge base, so removing that list is not a policy
change. Coverage recorded while tests were excluded no longer applies. Test
snapshots now follow the rules for any other text file, including the size limit
and the version 16 check for changes that Git's diff hides.

Review policy version 16 blocks coverage when Git's diff may not show the whole
change to a text file. Git prints only `Binary files ... differ` when a file has
the `-diff` attribute, or when text replaces a binary file. A textconv driver can
drop or rewrite lines. The reviewer still gets the driver's output, but DiffOwl
also collects the diff without conversion and blocks a file whose two patches
differ. DiffOwl records these files as `changed-file-unavailable`. The review's
diagnostics name each file recorded under that code, with the reason.
A file small enough to show in full does not block, and the input budget cannot
omit that copy. Renames without edits, mode changes, and empty files have no
hidden lines and do not block. A full copy shows the new contents, not removed
lines, and a deleted file does not block either: the reviewer sees that it was
removed, but not its former contents. To clear the
block, set the file's `diff` attribute in `.gitattributes` or
`.git/info/attributes` and review again, or exclude the file. Earlier reviews
could count such a change as covered, so readiness requires a new checkpoint
after the upgrade.

Review policy version 15 separates changed binary files from files DiffOwl could
not read. A binary file has no text to review, so it does not block coverage.
The reviewer still sees its path and status, and the review says that its raw
contents were not reviewed, even when a textconv driver gave the reviewer
converted text. Coverage of a binary file means only that the reviewer saw that
it changed. A file of any size is binary when its extension names a known binary
format (`src/review/language.ts`) and its first 8,000 bytes contain a NUL byte,
which is Git's own test. Everything else fails closed: a NUL byte in any other
format, oversized text, and failed reads still count as unavailable. The list
omits formats that can run, such as `.wasm`, `.exe`, and `.jar`, because a
`ready` result does not say that code went unreviewed. Accepting one takes an
`exclude` rule, which is a [policy change](#branch-policy-changes) a person must
acknowledge. Any other unlisted binary format needs an entry in the list or an
`exclude` rule. The context manifest gains no new degradation code, because
older clients that share the state database reject codes they do not know. A
review recorded as incomplete under an earlier version stays incomplete.

Review policy version 14 covers the deletion at the original path when a commit
moves a file to an excluded path. Earlier reviews could omit that deletion, so
readiness requires a new checkpoint after the upgrade.

Review policy version 11 adds supplemental excerpts from neighboring source
files and build definitions. Text matches do not establish caller coverage.
The review can still earn coverage if this optional search fails. A file
without a registered parser gets diff and file context and can earn coverage.
A registered parser that fails to load or run still blocks coverage. The
TypeScript import index runs only when the review includes a TypeScript module.

DiffOwl bounds supplemental context from related files, file copies and outlines, nearby lines, AST symbols
(including shallow-depth symbol selection), and import-reference source
excerpts. Their truncation/omission counts remain in the captured context
manifest. A review's input must fit the 1,048,576-character provider input
limit, the Codex App Server's measured limit and the strictest known. The
supplemental excerpts fill whatever the prompt frame and the required content
leave, and are omitted in that order, largest first, when they do not fit. The
required content is the complete changed diff and every reference location. If
the required content alone exceeds the limit, the review fails before any
provider call with an input-too-large error and establishes no coverage. A
shortened full-file copy that is not rendered is not missing review input.
Truncated changed hunks, unavailable changed files, parser/index collection
failures, and other unaccepted degradations still prevent complete coverage.
Each interpretation change changes the policy hash; older reviews are not
upgraded.

A successful newer compatible attempt can replace a failed attempt at the same
input. An unresolved newer failure must not be hidden behind an older successful
proof. A newly running attempt likewise prevents handoff until its outcome is
known. Old failure history remains evidence; it is never deleted by a query.
Replacement evidence includes compatible publications outside the selected
coverage chain. A manual retry can supersede a hook failure, but a remaining
hook marker still represents queued work and prevents handoff.

A completed review that establishes no coverage, because its input was not
verified or it ran under another policy, is decided by coverage, not by time.
If the selected checkpoint, a repair review in its chain, or a clean merge of the
base that the chain accepts already covers its commit, including a side commit
that a covered merge brought in, it does not block handoff, even when it
finished later, as a hook review of a rebased commit can. Its findings still
count as blockers. This rule never sets aside a publication with no recorded
coverage, from before schema 8, because nothing accounts for its untracked
findings. Failed and running attempts are outside this rule.

## Branch policy changes

Status: accepted on 2026-11-02. Tracks #215.

Readiness evaluates coverage against the review policy read from the working
tree. A branch controls that file, so an agent could add `exclude` globs, drop
`rules`, or lower `min_confidence`, run one full review under the looser policy,
and obtain `ready`. Policy identity alone cannot catch this, because the review
and the query agree with each other.

Readiness therefore also computes the policy hash from `.diffowl.yml` at
`target.merge_base_commit` (a base without the file means the defaults) with the same `reviewPolicySha256` used for coverage, over the whole
effective policy, so new policy knobs are covered when they enter that hash. The base
side uses the depth its own config selects; the branch side uses the `--depth` value or
its configured depth, so choosing a shallower depth by flag is also a policy change. The
base config is the nearest `.diffowl.yml` walking up from the directory the command was
invoked from (not from the discovered project root) to the repository root, the same
start point the working tree uses to discover its project root. When the two hashes
differ, the proof is `not-ready` with reason `policy-changed-on-branch` and next action
`acknowledge-policy-change`, until a matching acknowledgement exists. The gate applies
to an otherwise ready result; higher-priority reasons still report first, and
`policy_change` stays visible while they are repaired. Legitimate policy changes are
not forbidden: they need a person's decision. Edits that do not alter the effective
policy (comments, `timeout`, `server`) do not trigger it.

An unparseable `.diffowl.yml` at the base (including one the current schema no longer
accepts, such as a key removed by a later DiffOwl version) is never read as the default
policy and does not make readiness an error, which would deadlock a branch that repairs
it. Its identity is `invalid:` followed by the SHA-256 of the file's bytes, so it always
differs from a real policy and requires the same acknowledgement.

### Why non-ready with a terminal acknowledgement

A ready result plus a `policy_changed_on_branch` diagnostic was rejected. Agents are
told to hand off when exit 0 and `ready` hold, and a diagnostic on a ready result is
exactly the field an automation or an agent summarizing its work drops. The failure
mode is silent: the loosened gate looks identical to a passing one. A non-ready
reason fails closed for every consumer that follows `next_action`, including older
clients that do not know the new value.

Making it non-ready needs a way out, otherwise legitimate policy changes could never
be handed off. The acknowledgement is keyed on the pair (base policy hash, branch policy
hash), so it approves one decision and any further policy edit invalidates it. The base
commit is deliberately not part of the key: a fetch that moves the base without changing
either policy keeps the decision. `diffowl policy accept` prints the differing policy
fields, named as in `.diffowl.yml`, and requires the user to type `accept`. The
readiness diagnostic prints the exact command, `diffowl policy accept --base <OID>` from
`target.base_commit`, plus `--depth <depth>` when the query used `--depth`. It refuses
unless both stdin and stdout are a terminal, which stops the ordinary agent path of
running a shell command with piped I/O.

Limits, stated plainly: this is friction against an agent that follows its
instructions, not a security boundary. The acknowledgement is stored as
`policy-acknowledgements.json` in the shared DiffOwl state directory (the same
directory as the state database, outside the committed tree), and a process with
write access to that directory or a pseudo-terminal could forge or satisfy it. The
managed AGENTS.md block and the handoff workflow tell agents not to. Forge-side
protection (for example reading policy from a protected default branch in CI) remains
the stronger control and is outside this local contract. Replacing the working-tree
policy with the base policy remains out of scope.

### Contract and schema

`schema_version` stays 1. The change is additive: a new `policy_change` field (`null`
when the base policy equals `policy_sha256`, otherwise `{ "base_policy_sha256": string,
"acknowledged": boolean }`; the branch side is `policy_sha256`), plus a new reason and next
action. Consumers are already required to
treat an unknown action or version as no proof, so an older client fails closed
instead of reading the new state as ready. The meaning of `ready` is unchanged and a
ready result continues to carry every earlier field. When not acknowledged, the
diagnostic names both hashes and the exact acknowledgement command.

## Finding and worktree policy

Actionable means warning or error after the review's confidence policy. Relevant
findings with open, regressed, or deferred status block readiness unless a matching
pre-existing verification applies. Fixed and dismissed findings do not block.
Informational findings do not block. Actionable
output without durable identity blocks because its disposition cannot be proved.
Version 1 preserves its count and cannot record a lifecycle disposition for an
untracked concern; a later omission does not clear that blocker.
Finding relevance includes merged side-branch commits, while coverage repairs
follow the first-parent chain. Absence from a later review never resolves a
finding, and neither does rewriting the commit it was reported on.

### Findings from rewritten commits

An amend, rebase, or squash replaces the reviewed commits, so their findings are
no longer in the branch's history. Such a finding still blocks when the branch has a
commit that makes the same whole change, or when
the branch still has what it flagged. Every worktree shares the ledger, so the replaced
commit can also belong to another branch. Readiness decides from content, in this
order, and only for unresolved warnings and errors. If a review of the current
history also reported the finding, that report stands, unless it was informational
and the replaced commit's review is newer:

1. If the flagged file is unchanged on the branch, the finding does not apply. If
   the file is missing at `HEAD`, readiness follows Git's rename detection from the
   reviewed commit.
2. If the quoted code is in the file at `HEAD` and not at the merge base, the
   branch itself adds the flagged code, and the finding blocks. This needs no
   access to the old commit.
3. If the quote was in the file at the reviewed commit and is gone at `HEAD`, the
   flagged code was removed or edited, and the finding does not block.
4. Otherwise the quote cannot place the finding: the merge base has that code too,
   or the review quoted removed or abridged lines. The finding blocks when the
   branch still makes at least half of the reviewed change around the quote,
   counted in added and removed lines. If no change is near the quote, the whole
   change to the file counts. The reviewed change is either what the review read or
   what the branch had changed by that commit. Unrelated branches can share a few
   generic lines, but rarely half.

Matching a quote ignores case, whitespace, line breaks, and trailing commas.

A concern that quoted no code has no file to check. It blocks while the branch
still makes the whole reviewed change, in every file that the current
`include` and `exclude` patterns accept. Rewording or rebasing does not clear it.
Editing that change, or renaming its files, does. For a merge commit, the reviewed
change includes what the merge brought in.

When such a finding or concern contributes to a `finding-blocked` result, the
diagnostic says so and gives each finding's ID and reviewed commit.

Limits:

- Step 4 and concerns without a quote need the old commit. If Git has deleted it,
  they stop blocking, because nothing else tells this branch's report from one on
  another branch.
- Any other edit to the quoted code during a rewrite clears the finding here, even
  one that does not fix it, such as a formatter that changes quote marks. A rewrite
  that edits the change also needs a new review, which reads the edited code.
- Step 4 compares added and removed lines exactly. A rewrite that also reformats
  most of the change around the quote clears the finding.
- Code that moved to another file counts as removed unless Git detects a rename.
  Git's search is limited, so a rebase across thousands of new files can miss one.
- For a concern without a quote about a change with no text lines, such as a file
  mode, only a rewrite that leaves every file as it was keeps it.
- A finding also blocks another branch that adds the same quoted code to the same
  file. The ledger already treats those as one finding.

This rule changes neither review input nor policy, so the review policy version
stays the same.

### Finding results and dispositions

Version 1 adds `blocking_findings` without changing the counts or the readiness
decision. It lists each blocking finding with a durable ID once as
`{ id, status, review_id }`, newest relevant observation first. The `review_id`
identifies the observation on this branch, or on the rewritten commit when no
review of the current history reported the finding. Its length equals the sum of `open`,
`regressed`, and `deferred` in `blockers`. Untracked concerns remain count-only.

An operator can verify an open or deferred finding as pre-existing with
`diffowl findings verify-pre-existing`. The operator supplies a tracking issue
URL and an attestation that the same failure occurred at the merge base and
`HEAD`, with the expected result and verification method. The command checks
the supplied values and the current clean checkout. It does not execute the
verification or fetch the issue. See the [evidence format](reference.md#verify-a-pre-existing-finding).

The verification applies to the resolved base, merge base, `HEAD`, policy,
latest relevant review observation, and lifecycle state. A change to any of them
requires fresh verification. The finding's status and history remain intact.
Readiness lists matching records in `pre_existing_findings` and excludes them
from `blocking_findings` and blocker counts. Regressed and untracked findings
cannot receive this verification. Deferral alone still blocks readiness.

The branch history determines which observations count, apart from those carried
over from [rewritten commits](#findings-from-rewritten-commits). Worktrees still share
each finding's current status. Fixing a finding on one branch can clear the same
ID on another branch that lacks the fix. Verify the fix on the target branch
when both branches saw the same concern.

Inspect observations within the branch's coverage/history, not the global
`last_review_id` pointer: another worktree can move that pointer. Reuse the
existing file-plus-evidence fingerprints and authoritative lifecycle events.
Do not change identity, infer a disposition, or silently drop unresolved
findings by choosing a more convenient review.

Tracked modifications, staged changes, submodule changes, and non-ignored
untracked files prevent ready. Ignored files are outside this Git cleanliness
claim. Readiness reports the committed identity even when dirty, but does not
extend the proof to those local edits. It cannot prove the absence of transient
or ignored writes during a review.

## State and next-action matrix

Exit 0 means ready; exit 1 means a derived not-ready result; exit 2 means the
query could not establish a trustworthy result. JSON contains no timestamps or
random IDs generated by the query, so stable inputs produce byte-equivalent
output. Errors remain distinct from a missing review and never become an empty
successful result.

| Input                                                               | Reason                   | Next action                                 | Exit |
| ------------------------------------------------------------------- | ------------------------ | ------------------------------------------- | ---- |
| State database absent                                               | missing-review           | full branch review                          | 1    |
| Only staged or commit reviews                                       | incomplete-coverage      | full branch review                          | 1    |
| No branch review read exactly this branch's change                  | incompatible-lineage     | full branch review                          | 1    |
| Policy differs or historical evidence insufficient                  | incompatible-policy      | full branch review                          | 1    |
| Branch policy differs from the merge base's and is not acknowledged | policy-changed-on-branch | ask the user to run `diffowl policy accept` | 1    |
| HEAD advanced with an uncovered repair                              | stale-coverage           | review uncovered change                     | 1    |
| Review queued or running for relevant work                          | review-pending           | wait and query again                        | 1    |
| Relevant attempt failed without a later successful replacement      | review-failed            | inspect failure and retry                   | 1    |
| Local Git changes                                                   | dirty-worktree           | commit or restore local changes             | 1    |
| Unhandled actionable findings, including from rewritten commits     | finding-blocked          | inspect and disposition findings            | 1    |
| Complete compatible current coverage, clean checkout, no blockers   | ready                    | hand off                                    | 0    |
| Git, config, SQLite, or runtime-state read failure                  | operational-error        | repair the named dependency                 | 2    |
| Older database schema                                               | operational-error        | explicitly migrate with a write command     | 2    |
| Newer or incompatible database schema                               | operational-error        | use a compatible DiffOwl build              | 2    |

Operational errors take precedence over all derived results. The result should
retain independent blocker counts and coverage facts rather than discard them
when another condition supplies the primary reason. Pending work takes priority
over starting duplicate reviews. Dirty work precedes reviewing a new snapshot.

The versioned JSON includes result, reason, next action, resolved base/merge-base/
head, coverage checkpoint and ordered repair review IDs, policy identity, any branch policy change, and
blocking finding counts, worktree cleanliness, and uncovered commit IDs. An operational error includes a bounded diagnostic and
any identity already resolved; it contains no reassuring `ready` state.

For `review-failed`, `failure` identifies the affected target and, when an
execution exists, its ID, terminal outcome, last update time, and last known
phase. `kind` distinguishes a failed execution, an abandoned runner, a missing
publication, and a failed hook queue item. A hook-only failure has no execution
ID or phase and includes its commit, time, and exit code. Unavailable fields are
`null`; other readiness results include `failure: null`. Abandoned runners retain
`terminal_outcome: running` to show that no terminal result was recorded.
Readiness reports only these bounded structured details, not raw failure text,
provider output, prompts, or credentials.

## Persistence and runtime ownership

Current `review_operations` already owns resolved `base_commit`,
`merge_base_commit`, `head_commit`, and `diff_hash`; `reviews.targetCommit` is a
projection of `head_commit`. Preserve these facts and existing IDs. Add only the
missing compatibility facts; do not create a parallel review history or store
derived current/stale/superseded/ready flags.

Completed evidence and finding lifecycle are shared through the repository's
existing state root. Hook queues and active hook coordination are checkout-local.
Direct running executions use their existing ownership evidence. A query must
not call the current hook queue enumerator, which removes orphan result files,
or the findings-summary fallback, which logs and hides read errors. Malformed
runtime state is an error, not an empty queue. Stale owners are reported without
being removed or rewritten.

Read a byte-stable copy of the database and WAL into a private temporary directory,
query that copy, and remove it. SQLite readers can create sidecars even with
read-only mode; no SQLite connection opens the repository database. Compare Git,
policy, and hook-queue inputs around the query and return an error if they change.
The proof describes the captured database snapshot, not future mutations. Reading must not recreate deleted state,
upgrade a schema, prune executions, or create logs.

## Acceptance evidence

Confirmed test boundaries: the shared readiness service using
real disposable Git/SQLite state, and the freshly built CLI's JSON, exit codes,
and before/after file/database state. Production review persistence is exercised
through its existing application boundary; pure private helpers are not test APIs.

Cover every matrix row, deterministic repeat reads, linked worktrees, moved bases,
rebases, compatible repair chains with a missing middle commit, policy changes,
fixed/dismissed/deferred/regressed/informational findings, untracked findings,
live and stale runtime ownership, malformed runtime files, and read-only failures.
Migration evidence must preserve review/finding IDs, lifecycle history, and
fingerprints. A current query must never require provider credentials.

## Exclusions

No MCP, forge publishing, watcher, automatic review/disposition, independent
checker requirement, requirements-completeness claim, or hosted CI policy is
part of version 1. Requirements and checker evidence remain policy-neutral until
their own contracts ship. The separate telemetry-persistence failure encountered
while reviewing #179 needs a reproduced repair; it is not folded into this
readiness contract.

## Implemented persistence

Schema 8 adds `review_coverage` beside existing operation identities. It records
a policy hash, whether context was pinned to the reviewed commit while the
reviewer's checkout stayed clean at that same commit before and after execution
without blocking context degradation, and the untracked actionable-output count. Publication saves the
review, its findings, its final diagnostics, and this evidence in one transaction,
so a review with a coverage row is a published review. Reviews from before schema 8
have no coverage row and no retroactively invented evidence. DiffOwl then wrote a
Markdown report last, so the stored report path marks those reviews as published. Staged reviews establish no committed coverage. For an
`all-files-excluded` review, DiffOwl verifies the Git source against the target
commit and records coverage with the review. There is no provider execution.
A commit or branch review runs the provider in a disposable detached worktree of
the reviewed commit, so pre-collected context and supplemental provider file
tools read the same revision. Edits and commits in the launching checkout during
the review do not affect verification, and a historical repair gap can be
reviewed from the handoff checkout. Files Git does not track, such as installed
dependencies, and submodule contents are absent from that worktree. If the worktree cannot be created,
the review warns and runs in the launching checkout, where it establishes
verified coverage only if that checkout stays clean at the reviewed commit.
Recorded blocking degradations prevent the review from establishing complete
coverage. Readiness reports the review identity and captured blocking degradation
codes/counts in its diagnostic; an older incompatible review must not mask this
current-policy input failure. Repair the input problem before retrying the review. Intentional include/exclude policy
still defines the review scope; omitted findings never count as dispositions.

The command reads local state only. Active execution ownership is checked using
the existing local process lease; no model runtime or external provider is called.
