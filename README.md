# DiffOwl

```text
,___,
(O,O)
/)_)
" "
```

DiffOwl is an independent reviewer for agent-written code. It reviews a Git change with the model you choose, stores each finding in your repository, and remembers what you decided about it.

DiffOwl is a command-line tool. It reviews changes from any coding agent or person, works with any Git remote, and needs no DiffOwl account.

![Terminal demo. DiffOwl finds a time-unit bug in a commit, and the fix is recorded with the test that proves it. A later commit brings the bug back, so DiffOwl marks the same finding as regressed and reports that the branch is not ready.](docs/demo.gif)

The demo shows real reviews by DiffOwl 0.6.0 and GPT-6 Luna. The waiting time and some output are cut.

## What DiffOwl is good for

### A second reviewer that the author doesn't control

The agent that wrote a change should not be its only reviewer. When you ask it to check its own work, it brings the same assumptions that produced the bug.

DiffOwl starts every review from a clean prompt and context that it builds itself from the diff. The review runs through a backend you already use: OpenCode, the Codex CLI, the Claude Code CLI, Grok Build (Cursor SDK), or the Antigravity CLI. The reviewer can be the same model that wrote the code. What makes the review independent is the fresh context, not different model weights.

### Context for each language

DiffOwl reviews any text diff. At the default depth, it looks for [nearby code, related tests, and build settings](docs/reference.md#review-context) even when it has no parser for the language. It also extracts changed declarations and imports for Python, Go, Rust, Java, JavaScript, and TypeScript.

### Findings that remember what you decided

A review comment is easy to lose. A DiffOwl finding is a record in `.diffowl/state.db` with a stable ID that starts with `fnd_`. DiffOwl recognizes a finding again when a later review quotes the same code in the same file. The finding stays open until someone records an outcome:

- Dismiss a finding with a reason, and it stays dismissed when later reviews flag the same code.
- Mark a finding fixed, and DiffOwl requires the command that verified the fix. If a later review flags the same code again, the finding reopens as `regressed`.
- A later review that does not mention a finding leaves it open. Silence from the model is not a fix.

Repeated reviews stay readable. Each review labels a finding as new, existing, or regressed, and hides the findings you dismissed or deferred.

### Proof that a branch is ready to hand off

`diffowl readiness` answers one question: was every commit on this branch reviewed, and was every finding fixed or dismissed? It does not start a review or change anything. Agents can query it before they declare work done, and scripts can read its exit code.

### No service in the middle

The review loop and its state live in your checkout. Findings are stored on disk, where you and your agents read them directly. DiffOwl sends the review context to the backend and model you selected, so your code goes wherever that provider runs.

DiffOwl sets no limit on how many reviews you run. Your provider's usage limits still apply.

### What DiffOwl does not do

- It does not replace a hosted review platform. It posts to a pull request only when you run `diffowl publish` or turn on `diffowl publish auto`.
- It does not change your code. The optional `diffowl-resolve` skill lets a coding agent fix findings, and that agent records each outcome.
- It does not claim to find more bugs than the same model would find with the diff alone. DiffOwl's value is the workflow around the review.

## Run your first review

This walkthrough uses OpenCode, the default backend. To use Codex, Claude Code, Grok Build, or Antigravity, follow [Set up a review backend](docs/how-to.md#set-up-a-review-backend) and then continue from step 2.

You need Node.js 22.14.0 or newer and a Git repository with at least one commit. If you install DiffOwl with Homebrew, it installs Node for you.

1. Install OpenCode and start it:

   ```bash
   npm install --global @opencode/cli
   opencode
   ```

   In OpenCode, connect a model provider, then exit.

2. Install DiffOwl:

   ```bash
   npm install --global diffowl
   ```

   Or use Homebrew on macOS or Linux:

   ```bash
   brew install gutierrezje/tap/diffowl
   ```

   If you already installed DiffOwl with npm, [remove that copy first](docs/how-to.md#switch-from-npm-to-homebrew).

3. Set up DiffOwl in your repository:

   ```bash
   cd your-repository
   diffowl init
   ```

   DiffOwl prints the selected backend, lists the models from your connected providers, and asks you to pick one. It saves your model choice in `.git/diffowl/preferences.yml`, which Git never commits. It writes review policy to `.diffowl.yml`, which you can commit. It then offers to add DiffOwl instructions to `AGENTS.md` and to install hooks.

4. Review the last commit:

   ```bash
   diffowl
   ```

   When the review finishes, DiffOwl prints a summary, a numbered list of findings with their IDs, and a count of errors, warnings, and suggestions. If the model finds nothing, DiffOwl prints `No issues found.` That is a valid result.

5. List the open findings:

   ```bash
   diffowl findings
   ```

   If the list is empty, the review found nothing to record, and you are done.

6. Record what happened to one of them. Replace `fnd_abc` with an ID, or a unique ID prefix, from the list:

   ```bash
   diffowl findings dismiss fnd_abc --reason "The caller already validates this value."
   ```

   The finding leaves the open list. If a later review flags the same code, the finding stays dismissed.

When you fix a finding instead, commit the fix, then record it with the command that proves it:

```bash
diffowl findings fix fnd_abc --note "Added a null guard." --verified-by "pnpm run test"
```

## Switch reviewers automatically

If you write some PRs in Codex and others in Claude Code, sign in to both CLIs and set the pair once per repository.

```sh
diffowl reviewers codex:luna claude:haiku
diffowl reviewers --author luna   # preview Haiku
diffowl reviewers --author haiku  # preview Luna
```

Run `diffowl review` as usual inside either client. Haiku reviews Codex work and Luna reviews Claude Code work. Installed post-commit hooks remember which client queued each commit, even when a different session retries it. In a plain terminal, use `diffowl review --author opus` to identify the writer. With no author signal, the first reviewer wins.

Use a short name like `codex:luna` to follow the latest available Luna release or an ID like `codex:gpt-6-luna` to pin a version. Run `diffowl reviewers --reset` to return to your saved manual settings. See [automatic reviewer selection](docs/reference.md#automatic-reviewer-selection) for detection and overrides.

## Next steps

- [Review a branch before you open a pull request](docs/how-to.md#review-a-branch-before-you-open-a-pull-request)
- [Review every commit automatically](docs/how-to.md#review-every-commit-automatically)
- [Have a coding agent resolve findings](docs/how-to.md#have-a-coding-agent-resolve-findings)
- [Check that a branch is ready for handoff](docs/how-to.md#check-that-a-branch-is-ready-for-handoff)
- [Show the result on a GitHub pull request](docs/how-to.md#show-the-result-on-a-github-pull-request)
- [Use DiffOwl in scripts and CI](docs/how-to.md#use-diffowl-in-scripts-and-ci)
- [Command, configuration, and file reference](docs/reference.md)
- [Agent handoff workflow](docs/agent-handoff.md) and [readiness contract](docs/readiness-contract.md)

## Contribute

See [CONTRIBUTING.md](CONTRIBUTING.md) to set up a development checkout and open a pull request.

## License

MIT © [Jesus Gutierrez](https://github.com/gutierrezje)
