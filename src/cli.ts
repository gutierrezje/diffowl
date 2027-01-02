#!/usr/bin/env node

import { Command, InvalidArgumentError } from "commander";
import chalk from "chalk";
import ora from "ora";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { text } from "node:stream/consumers";
import { authorFamily, canRouteReviewer, parseReviewers, selectReviewer } from "./reviewers.js";
import {
  loadConfigWithDiagnostics,
  saveConfig,
  configExists,
  getDiffOwlDir,
  getProjectRoot,
  parseReviewContextDepth,
  type DiffOwlConfig,
  type LoadedConfig,
  type ReviewContextDepth,
} from "./config.js";
import {
  loadEffectiveReviewConfig,
  MissingModelError,
  resolveReviewBackendPreference,
} from "./effective-config.js";
import {
  getReviewPreferencesPath,
  loadPublishPreferences,
  loadReviewPreferences,
  resetReviewBackendModel,
  resetReviewBackendPreference,
  resetReviewBackendReasoning,
  savePublishPreferences,
  saveReviewBackendModel,
  saveReviewBackendPreference,
  saveReviewBackendReasoning,
  saveReviewers,
} from "./review-preference.js";
import {
  backendNames,
  reviewBackends,
  formatReviewBackend,
  formatReviewer,
  parseBackendModel,
  parseReviewBackend,
  type ReviewBackend,
  type ReviewSelection,
} from "./review/backend-selection.js";
import { parseReasoningVariant } from "./review/reasoning.js";
import { parseLatestOrdinalLocator } from "./output/locator.js";
import { ReviewCancelledError, RuntimeUnavailableError } from "./review/errors.js";
import type {
  ReviewFinding,
  ReviewProgressEvent,
  ReviewTiming,
  ReviewUsage,
} from "./review/types.js";
import { getOpenCodeFailureGuidance } from "./opencode/guidance.js";
import { runEvalCommand } from "./eval/command.js";
import { openCodeUpgradeNotice } from "./opencode/inspection.js";
import { canSelectModelInteractively, selectModel } from "./opencode/model-selection.js";
import {
  ensureServer,
  getInstalledOpencodeVersion,
  getRunningServer,
  OpenCodeAccessError,
  stopServer,
} from "./opencode/server.js";
import {
  installHook,
  installPushHook,
  getHookCommand,
  uninstallHook,
  uninstallPushHook,
  isHookInstalled,
  checkHookStale,
  checkRecentHookFailure,
  formatHookFailure,
  listPendingReviews,
  runHookReview,
  runHookWorker,
  releaseHookReviewLock,
  writeHookStatus,
} from "./git/hooks.js";
import { isGitRepo, hasCommits, readHeadCommit, resolveCommitRef } from "./git/diff.js";
import {
  agentInstructionExists,
  defaultInstallHook,
  defaultWriteInstruction,
  detectAgentClients,
  enableAgentPath,
  parseYesNo,
  yesNoPromptSuffix,
  type AgentPathResult,
} from "./integrations/agent-path.js";
import {
  isSessionClient,
  recordSessionModel,
  sessionClients,
} from "./integrations/agent-sessions.js";
import { installAuthorHook } from "./integrations/author-hooks.js";
import { installClaudeCodeHook } from "./integrations/claude-code.js";
import { getSharedDiffOwlDir } from "./git/state-root.js";
import { formatReview, printHeader } from "./review/formatter.js";
import {
  getPersistedReview,
  loadFindingOccurrenceCounts,
  type PersistReviewRunResult,
} from "./state/persist.js";
import {
  buildReviewJsonDocument,
  parseReviewOutputFormat,
  reviewStatusFromPersisted,
  writeJsonError,
  writeFully,
  writeReviewJsonSuccess,
  type BuildReviewJsonInput,
  type ReviewOutputFormat,
} from "./output/json.js";
import {
  formatFindingDetail,
  formatFindingList,
  formatFindingSummaryLine,
  renderFindingDetailJson,
  renderFindingListJson,
  renderFindingSummaryJson,
} from "./output/findings.js";
import { formatPendingReview, renderHookStatusJson } from "./output/hook-status.js";
import {
  deferFindingByLocator,
  dismissFindingByLocator,
  listUnresolvedFindings,
  LocatorAmbiguousError,
  LocatorNotFoundError,
  reopenFindingByLocator,
  requireFindingDetail,
  type FindingDetail,
  type LocatorScope,
  withFindingDatabase,
} from "./state/findings-query.js";
import {
  EMPTY_FINDING_SUMMARY,
  getFindingSummary,
  hasReportableFindings,
  logSummaryDegradation,
  type FindingSummary,
} from "./state/findings-summary.js";
import { InvalidFindingTransitionError } from "./state/db.js";
import { ProcessLeaseStartupError } from "./state/process-lease.js";
import { recordFix } from "./state/record-fix.js";
import type { FindingActor, ReviewExecutionRecord } from "./state/types.js";
import { resolveCompletedReviewExit } from "./review/gate.js";
import { getReviewFailureExecution, runReviewPipeline } from "./review/run.js";
import { getSlowestReviewExecutionPhase } from "./review/execution-telemetry.js";
import { createSelectedReviewExecutor } from "./review/executor.js";
import { createSingleReviewAssignment } from "./review/provenance.js";
import type { ReviewTarget } from "./review/target.js";
import { inspectReviewRuntimes } from "./review/runtime.js";
import { getReviewBackendFailureGuidance } from "./review/guidance.js";
import {
  getReadiness,
  verifyPreExistingFinding,
  type ReadinessOptions,
} from "./review/readiness.js";
import { requestCommentUpdate, runCommentUpdateWorker } from "./github/auto-update-worker.js";
import { publishBranchReview, type PublishOptions } from "./github/publish.js";
import { PreExistingComparisonSchema } from "./state/pre-existing.js";
import { renderReadiness } from "./output/readiness.js";
import {
  acceptPolicyChange,
  type AcceptPolicyChangeOptions,
  type AcceptPolicyChangeResult,
} from "./review/policy-change.js";

import { execa } from "execa";
import { z } from "zod";
import packageJson from "../package.json" with { type: "json" };

const program = new Command();
const REVIEW_INTERRUPT_FORCE_EXIT_MS = 30_000;
const NodeRuntimeDescriptionSchema = z.object({
  version: z.string(),
  modules: z.string(),
});
const CliErrorSchema = z.preprocess(
  (value) => (value instanceof Error ? value : new Error(String(value))),
  z.instanceof(Error),
);

type ReviewCommandOptions = {
  author?: string;
  staged: boolean;
  commit?: string;
  base?: string | true;
  hook: boolean;
  failOnFindings: boolean;
  depth?: string;
  reasoning?: string;
  model?: string;
  backend?: string;
  verbose: boolean;
  format: string;
};

program.name("diffowl").description("Local AI code review agent").version(packageJson.version);

program
  .command("readiness")
  .description("Check review coverage and findings for the committed branch without changing state")
  .option("--base <ref>", "Base ref; defaults to the locally detected default branch")
  .option("--depth <depth>", "Expected review context depth: shallow or default")
  .option("--format <format>", "Output format: text or json", "text")
  .action(async (options: { base?: string; depth?: string; format: string }) => {
    const format = resolveReviewOutputFormat(options.format);
    const request: ReadinessOptions = { projectRoot: getProjectRoot(), cwd: process.cwd() };
    if (options.base !== undefined) request.base = options.base;
    if (options.depth !== undefined) request.depth = parseReviewContextDepth(options.depth);
    const result = await getReadiness(request);
    console.log(format === "json" ? JSON.stringify(result) : renderReadiness(result));
    process.exitCode = result.exit_code;
  });

const policyCmd = program.command("policy").description("Manage the review policy gate");

policyCmd
  .command("accept")
  .description(
    "Acknowledge that this branch changed the review policy since it split from its base (terminal only)",
  )
  .option("--base <ref>", "Base ref; defaults to the locally detected default branch")
  .option("--depth <depth>", "Expected review context depth: shallow or default")
  .action(async (options: { base?: string; depth?: string }) => {
    const request: AcceptPolicyChangeOptions = {
      projectRoot: getProjectRoot(),
      cwd: process.cwd(),
    };
    if (options.base !== undefined) request.base = options.base;
    if (options.depth !== undefined) request.depth = parseReviewContextDepth(options.depth);
    let result: AcceptPolicyChangeResult;
    try {
      result = await acceptPolicyChange(request, {
        // Acknowledgement is a human decision: refuse unless a person is at a terminal.
        interactive: isInteractiveTerminal(),
        async confirm(change) {
          console.log(
            chalk.bold(
              "This branch changes the review policy relative to where it split from the base:",
            ),
          );
          for (const difference of change.differences) {
            console.log(`  ${chalk.cyan(difference.field)}`);
            console.log(`    base:   ${JSON.stringify(difference.base)}`);
            console.log(`    branch: ${JSON.stringify(difference.branch)}`);
          }
          console.log(chalk.dim(`  base policy   ${change.base_policy_sha256}`));
          console.log(chalk.dim(`  branch policy ${change.branch_policy_sha256}`));
          console.log(chalk.dim(`  merge base    ${change.merge_base_commit}`));
          return confirmByTyping("accept", "to allow reviews under this policy");
        },
      });
    } catch (error) {
      // Git failures (an unknown --base, or no merge base in a shallow or unrelated history) end here.
      console.error(
        chalk.red(
          `Could not check the review policy change: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      process.exit(1);
    }
    switch (result.kind) {
      case "not-interactive":
        console.error(
          chalk.red(
            "`diffowl policy accept` requires an interactive terminal. A person must run it; agents and scripts must not acknowledge a policy change.",
          ),
        );
        process.exit(1);
      case "unchanged":
        console.log(
          "The branch's review policy matches the policy where it split from its base. Nothing to accept.",
        );
        return;
      case "declined":
        console.log("Policy change not accepted.");
        process.exitCode = 1;
        return;
      case "accepted":
        await requestCommentUpdate("review");
        console.log(
          chalk.green(
            "✓ Policy change accepted for this base and branch policy pair. Any further policy edit requires a new acknowledgement.",
          ),
        );
        return;
    }
  });

const publishCmd = program
  .command("publish")
  .description(
    "Post this branch's review status to its GitHub pull request as one updating comment",
  )
  .option(
    "--pr [number]",
    "Pull request number; defaults to the current branch's open pull request",
    parsePullRequestNumber,
  )
  .option("--include-findings", "Describe findings that are not fixed, with dismissal reasons")
  .option("--no-include-findings", "Only count findings, whatever the saved choice is")
  .option("--dry-run", "Print the comment without posting it", false)
  .option("--depth <depth>", "Expected review context depth: shallow or default")
  .action(
    async (options: {
      pr?: number | true;
      includeFindings?: boolean;
      dryRun: boolean;
      depth?: string;
    }) => {
      try {
        const request: PublishOptions = {
          projectRoot: getProjectRoot(),
          cwd: process.cwd(),
          includeFindings:
            options.includeFindings ?? (await loadPublishPreferences()).includeFindings,
          dryRun: options.dryRun,
        };
        if (options.pr !== undefined && options.pr !== true) request.pullRequest = options.pr;
        if (options.depth !== undefined) request.depth = parseReviewContextDepth(options.depth);
        const result = await publishBranchReview(request, {
          interactive: isInteractiveTerminal(),
          async confirm({ body, url }) {
            console.log(body);
            console.log(
              chalk.yellow(
                `\nAnyone can read ${url}. At least one finding above was verified as a bug that is already in the base branch.`,
              ),
            );
            return confirmByTyping("publish", "to post this comment");
          },
        });
        switch (result.kind) {
          case "dry-run":
            console.log(result.body);
            console.error(chalk.dim(`Dry run for ${result.url}. Nothing was posted.`));
            return;
          case "not-interactive":
            console.error(
              chalk.red(
                "At least one finding was verified as a bug that is already in the base branch. Publishing it to a public repository requires a person to confirm in an interactive terminal. Nothing was posted.",
              ),
            );
            process.exitCode = 1;
            return;
          case "declined":
            console.log("Nothing was posted.");
            process.exitCode = 1;
            return;
          case "created":
          case "updated":
            console.log(chalk.green(`✓ Comment ${result.kind}: ${result.url}`));
            return;
        }
      } catch (error) {
        console.error(chalk.red(error instanceof Error ? error.message : String(error)));
        process.exit(1);
      }
    },
  );

publishCmd
  .command("auto")
  .description("Keep the pull request comment current without running this command again")
  .argument("[state]", "on or off; prints the saved choice when omitted", parseOnOff)
  .action(async (state?: boolean) => {
    try {
      if (state === undefined) {
        const { auto } = await loadPublishPreferences();
        console.log(`Automatic pull request comments: ${auto ? "on" : "off"}`);
        return;
      }
      if (!state) {
        await savePublishPreferences({ auto: false });
        await uninstallPushHook();
        console.log(chalk.green("✓ Automatic pull request comments are off"));
        return;
      }
      if (!(await isGitRepo())) throw new Error("Not a git repository");
      // Without the hook, a review that finishes before the push would never reach the comment.
      const hook = await installPushHook();
      await savePublishPreferences({ auto: true });
      console.log(chalk.green("✓ Automatic pull request comments are on"));
      console.log(chalk.dim(`Pre-push hook: ${hook.hookPath}`));
      if (hook.kind === "husky" && hook.bridgeChanged) {
        console.log(chalk.yellow(`Commit this portable hook change: ${hook.hookPath}`));
      }
      console.log(
        chalk.dim(
          "DiffOwl posts through your gh login on pull requests you opened, after a review, a finding change, or a push. Results: .diffowl/hook.log",
        ),
      );
      await warnAboutStaleReviewHook();
    } catch (error) {
      console.error(chalk.red(CliErrorSchema.parse(error).message));
      process.exit(1);
    }
  });

publishCmd
  .command("include-findings")
  .description("Always describe findings that are not fixed, with dismissal reasons")
  .argument("[state]", "on or off; prints the saved choice when omitted", parseOnOff)
  .action(async (state?: boolean) => {
    try {
      if (state === undefined) {
        const { includeFindings } = await loadPublishPreferences();
        console.log(`Findings in pull request comments: ${includeFindings ? "on" : "off"}`);
        return;
      }
      await savePublishPreferences({ includeFindings: state });
      console.log(chalk.green(`✓ Findings in pull request comments are ${state ? "on" : "off"}`));
      if (!state) return;
      console.log(
        chalk.yellow(
          "Comments will show finding titles, locations, and your dismissal reasons. On a public repository anyone can read them, and automatic updates post them without a preview.",
        ),
      );
      await warnAboutStaleReviewHook();
    } catch (error) {
      console.error(chalk.red(CliErrorSchema.parse(error).message));
      process.exit(1);
    }
  });

/** Builds from before 0.7.0's release can reject publishing choices, so their hook would not review. */
async function warnAboutStaleReviewHook(): Promise<void> {
  const { installed, stale } = await checkHookStale();
  if (installed && stale) {
    console.log(
      chalk.yellow(
        "Your post-commit hook runs another DiffOwl build. If that build is older than these settings, its reviews fail. Run `diffowl hook install` to update it.",
      ),
    );
  }
}

// Default command: review last commit
program
  .command("review", { isDefault: true })
  .description("Review the last commit, staged changes, or committed branch changes")
  .option("--staged", "Review staged changes instead of last commit")
  .option("--commit <ref>", "Review a specific commit ref instead of HEAD")
  .option("--base [ref]", "Review committed branch changes since the merge base")
  .option("--hook", "Running from git hook (non-blocking mode)")
  .option("--fail-on-findings", "Exit 1 when the review status is open")
  .option("--depth <depth>", "Review context depth: shallow or default")
  .option("--reasoning <variant>", "Backend-native reasoning variant")
  .option("--author <family>", "Identify the author for automatic reviewer selection")
  .option("--model <id>", "Review model override")
  .option("--backend <backend>", `Review backend override: ${backendNames.join(", ")}`)
  .option("--verbose", "Include suppressed findings and extra review details")
  .option("--format <format>", "Output format: text or json", "text")
  .action(async (options: ReviewCommandOptions) => {
    const format = resolveReviewOutputFormat(options.format);
    const jsonMode = format === "json";
    const commitRef = options.commit;
    const commitRequested = commitRef !== undefined;
    const hookCommit = options.hook && commitRequested ? commitRef : undefined;
    const hookLock = options.hook ? process.env["DIFFOWL_HOOK_LOCK"] : undefined;
    if (hookLock) {
      process.once("exit", () => releaseHookReviewLock(hookLock));
    }

    if (options.hook) {
      await writeHookStatus(0, hookCommit, "Review started.");
    }

    const totalStart = performance.now();
    const timings: ReviewTiming[] = [];

    // Preflight checks
    const gitRepoStart = performance.now();
    const isRepo = await isGitRepo();
    timings.push(createCliTiming("git-repo-check", "Git repository check", gitRepoStart));
    if (!isRepo) {
      await failReview(format, "Not a git repository", { hook: options.hook, hookCommit });
    }

    const reviewOverrides: Parameters<typeof loadEffectiveReviewConfigOrExit>[0] = {
      author: await authorFamily(process.env, options.author),
    };
    if (options.backend !== undefined) {
      reviewOverrides.backend = options.backend;
    }
    if (options.model !== undefined) {
      reviewOverrides.model = options.model;
    }
    if (options.reasoning !== undefined) {
      reviewOverrides.reasoning = options.reasoning;
    }
    // Explicit and non-interactive reviews use the same selection precedence on first run.
    if (
      !configExists() &&
      !jsonMode &&
      canSelectModelInteractively(process.stdin.isTTY, process.stdout.isTTY) &&
      options.model === undefined &&
      !process.env["DIFFOWL_MODEL"]?.trim() &&
      (options.backend !== undefined ||
        (await loadReviewPreferencesOrExit()).reviewers.length === 0)
    ) {
      console.log(chalk.yellow("No .diffowl.yml found. Running first-time setup...\n"));
      try {
        await runInit(options.backend);
      } catch (error) {
        failConfigError(CliErrorSchema.parse(error));
      }
    }
    const effective = await loadEffectiveReviewConfigOrExit(reviewOverrides, format);
    const { config, selection } = effective;
    const reviewWarnings = [...effective.warnings];
    const projectRoot = getProjectRoot();
    const diffOwlDir = await getSharedDiffOwlDir();
    const baseRequested = options.base !== undefined;
    if (options.staged && commitRequested) {
      await failReview(format, "Cannot use --staged and --commit together", {
        hook: options.hook,
        hookCommit,
      });
    }
    if (options.staged && baseRequested) {
      await failReview(format, "Cannot use --staged and --base together", {
        hook: options.hook,
        hookCommit,
      });
    }
    if (commitRequested && baseRequested) {
      await failReview(format, "Cannot use --commit and --base together", {
        hook: options.hook,
        hookCommit,
      });
    }

    let target: ReviewTarget;
    if (options.staged) {
      target = { kind: "staged" };
    } else if (commitRequested) {
      target = { kind: "commit", ref: commitRef };
    } else if (options.base !== undefined) {
      target = { kind: "base" };
      if (options.base !== true) {
        target.ref = options.base;
      }
    } else {
      target = { kind: "last-commit" };
    }
    const depth = resolveReviewDepth(options.depth, config);
    const verbose = Boolean(config.verbose || options.verbose);

    if (target.kind !== "staged") {
      const hasCommitsStart = performance.now();
      const commitsExist = await hasCommits();
      timings.push(createCliTiming("git-commit-check", "Git commit check", hasCommitsStart));
      if (!commitsExist) {
        await failReview(format, "No commits found in this repository", {
          hook: options.hook,
          hookCommit,
        });
      }
    }

    if (!jsonMode) {
      printHeader();
      if (effective.route)
        console.log(
          chalk.dim(
            `Reviewer ${formatReviewer(selection.backend, selection.requestedModel)} (author ${effective.route.author}, ${effective.route.reason})`,
          ),
        );
      for (const warning of reviewWarnings) {
        console.warn(chalk.yellow(`⚠ ${warning}`));
      }
      if (reviewWarnings.length > 0) console.log();
    }

    const hookFailure = await checkRecentHookFailure();
    if (hookFailure && !jsonMode) {
      console.log(chalk.yellow(`⚠ ${formatHookFailure(hookFailure)}`));
      console.log();
    }

    const spinner = jsonMode
      ? null
      : ora({
          text: "Building local review context...",
          color: "cyan",
          discardStdin: false,
        }).start();
    const cancelController = new AbortController();
    let interruptExitCode: number | undefined;
    let interruptForceExit: ReturnType<typeof setTimeout> | undefined;
    let interruptMessage: string | undefined;
    // Execa's signal-exit listener re-sends a signal if no other listener remains.
    // Keep ours registered through this dispatch so we can journal cancellation.
    for (const [signal, key, code] of [
      ["SIGINT", "C", 130],
      ["SIGTSTP", "Z", 146],
    ] as const) {
      const interrupt = () => {
        process.nextTick(() => process.off(signal, interrupt));
        if (cancelController.signal.aborted) return;
        interruptExitCode = code;
        interruptMessage = `Review cancelled by user (Ctrl+${key}).`;
        interruptForceExit = handleReviewInterrupt({
          cancelController,
          spinner,
          jsonMode,
          message: interruptMessage,
          forceExitCode: options.hook ? 0 : code,
        });
      };
      process.on(signal, interrupt);
    }

    try {
      const executor = createSelectedReviewExecutor(
        createSingleReviewAssignment(selection, effective.reasoning),
      );
      const outcome = await runReviewPipeline({
        executor,
        target,
        config,
        depth,
        verbose,
        projectRoot,
        diffOwlDir,
        timings,
        persistEmptyDiff: jsonMode,
        initialDiagnostics: effective.warnings,
        signal: cancelController.signal,
        onProgress: (event) => {
          if (spinner) {
            spinner.text = formatReviewProgress(event);
          }
        },
        onDiagnostics: (diagnostics) => {
          if (!spinner) {
            return;
          }
          spinner.warn("Local review context built with warnings.");
          for (const diagnostic of diagnostics) {
            console.log(chalk.yellow(`  - ${diagnostic}`));
          }
          console.log();
          spinner.start(`Connecting to ${formatReviewBackend(selection.backend)}...`);
        },
        onStatus: (message) => {
          if (spinner) {
            spinner.text = message;
          }
        },
        onWarning: (message) => {
          reviewWarnings.push(message);
          if (spinner) {
            const status = spinner.text;
            spinner.warn(message);
            if (!cancelController.signal.aborted) spinner.start(status);
          }
        },
      });
      if (interruptForceExit !== undefined) clearTimeout(interruptForceExit);

      if (outcome.kind === "empty-diff") {
        spinner?.stop();
        printReviewExecutionDetails(selection, null, jsonMode);
        console.log(chalk.yellow("No changes to review"));
        if (options.hook) {
          await writeHookStatus(0, hookCommit);
        }
        process.exit(0);
      }

      if (outcome.kind === "skipped") {
        spinner?.stop();
        printReviewExecutionDetails(selection, null, jsonMode);
        if (jsonMode) {
          await emitReviewJsonSuccess({
            diffOwlDir,
            reviewId: outcome.persisted.reviewId,
            persisted: outcome.persisted,
            suppressed: { outsideChangedFiles: [], belowConfidence: 0 },
            verbose,
            timings: outcome.timings,
            selection,
            effectiveModel: null,
          });
        } else {
          console.warn(chalk.yellow(outcome.summary));
        }
        if (options.hook) {
          await writeHookStatus(0, hookCommit);
        } else {
          await requestCommentUpdate("review");
        }
        process.exit(0);
      }

      const report = outcome.report;
      spinner?.succeed("Review complete.");
      if (!jsonMode) {
        console.log(); // Space after spinner
      }
      const outputTimings = [
        ...outcome.timings,
        createCliTiming("total", "Total review command", totalStart),
      ];
      printReviewExecutionDetails(selection, outcome.effectiveModel, jsonMode);

      if (jsonMode) {
        await emitReviewJsonSuccess({
          diffOwlDir,
          reviewId: outcome.persisted.reviewId,
          persisted: outcome.persisted,
          suppressed: outcome.suppressed,
          verbose,
          timings: outputTimings,
          usage: outcome.usage,
          selection,
          effectiveModel: outcome.effectiveModel,
          execution: outcome.execution,
        });
      } else {
        // The review is saved, so a reader that closes the pipe early, like `head`, is no failure.
        containStdoutErrors();
        await writeFully(process.stdout, `${formatReview(report, { target })}\n\n`).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "EPIPE") throw error;
          },
        );
        printExecutionTelemetrySummary(outcome.execution);
        printTimingSummary(outputTimings);
      }
      const status = reviewStatusFromPersisted({ skippedReason: null }, outcome.persisted);
      const { exitCode, announceFailure } = resolveCompletedReviewExit({
        status,
        cliFlag: Boolean(options.failOnFindings),
        configEnabled: config.gate.fail_on_findings,
        hook: Boolean(options.hook),
        jsonMode,
      });
      if (options.hook) {
        await writeHookStatus(0, hookCommit);
      } else {
        // The hook worker asks once, after its whole queue.
        await requestCommentUpdate("review");
      }
      if (announceFailure) {
        console.error(chalk.red("Review gate failed: open findings remain."));
      }
      process.exit(exitCode);
    } catch (err) {
      if (interruptForceExit !== undefined) clearTimeout(interruptForceExit);
      spinner?.stop();
      const failedExecution = getReviewFailureExecution(err);
      // A provider can detect a repository mutation or failed teardown while
      // handling Ctrl+C. Only a cancellation error should hide that diagnostic.
      if (
        err instanceof ReviewCancelledError ||
        (cancelController.signal.aborted && err === cancelController.signal.reason)
      ) {
        const message = appendReviewWarnings(
          interruptMessage ?? "Review cancelled by user.",
          reviewWarnings,
        );
        if (jsonMode) {
          writeJsonError(message, failedExecution);
        } else if (!cancelController.signal.aborted) {
          console.log(chalk.yellow(`\n${message}`));
        }
        if (options.hook) {
          await writeHookStatus(1, hookCommit, message);
          process.exit(0);
        }
        if (!cancelController.signal.aborted) {
          process.exit(130);
        }
        process.exitCode = interruptExitCode ?? 130;
        exitOnceWritten();
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      // No reviewer ran, so its name and setup advice would mislead.
      const listenerFailed = err instanceof ProcessLeaseStartupError;
      const guidance = listenerFailed
        ? []
        : getReviewBackendFailureGuidance(selection.backend, err);
      const failureMessage = listenerFailed
        ? `Review failed: ${message}`
        : `${formatReviewBackend(selection.backend)} review failed: ${message}`;
      if (jsonMode) {
        writeJsonError(
          appendReviewWarnings(
            guidance.length === 0
              ? failureMessage
              : `${failureMessage} Next action: ${guidance.join(" ")}`,
            reviewWarnings,
          ),
          failedExecution,
        );
      } else {
        console.error(chalk.red(`\n${failureMessage}`));
        for (const line of guidance) {
          console.log(chalk.dim(line));
        }
      }
      if (options.hook) {
        await writeHookStatus(1, hookCommit, failureMessage);
        process.exit(0);
      }
      process.exit(1);
    }
  });

/**
 * Exits soon after the output is written. A file lookup on an unreachable network drive cannot be
 * cancelled, and would otherwise hold the process open for many seconds.
 */
function exitOnceWritten(): void {
  const exitWithin = (ms: number) => setTimeout(() => process.exit(), ms).unref();
  // A reader that stopped reading must not hold it open either.
  exitWithin(REVIEW_INTERRUPT_FORCE_EXIT_MS);
  process.stdout.write("", () => process.stderr.write("", () => exitWithin(1_000)));
}

function formatReviewProgress(event: ReviewProgressEvent): string {
  switch (event.type) {
    case "server":
    case "session":
    case "idle":
      return event.message;
    case "tool":
      return `OpenCode tool: ${event.message}`;
    case "output":
      return event.message;
    case "timing":
      return event.message;
  }
}

async function describeNodeRuntime(node: string): Promise<string> {
  try {
    const { stdout } = await execa(node, [
      "-p",
      "JSON.stringify({ version: process.version, modules: process.versions.modules })",
    ]);
    const parsed = NodeRuntimeDescriptionSchema.safeParse(JSON.parse(stdout));
    if (parsed.success) {
      return `${node} (${parsed.data.version}, ABI ${parsed.data.modules})`;
    }
  } catch {}
  return node;
}

function resolveReviewDepth(
  value: Parameters<typeof parseReviewContextDepth>[0],
  config: DiffOwlConfig,
): ReviewContextDepth {
  if (value === undefined) {
    return config.context.depth;
  }

  try {
    return parseReviewContextDepth(value);
  } catch {
    console.error(chalk.red(`Invalid review depth: ${String(value)}`));
    console.error(chalk.dim("Expected one of: shallow, default"));
    process.exit(1);
  }
}

function createCliTiming(phase: string, label: string, start: number): ReviewTiming {
  return { phase, label, ms: Math.max(0, Math.round(performance.now() - start)) };
}

function printTimingSummary(timings: ReviewTiming[]): void {
  if (timings.length === 0) return;

  const ordered = [
    ...timings.filter((timing) => timing.phase !== "total"),
    ...timings.filter((timing) => timing.phase === "total"),
  ];

  console.log(chalk.dim("Timing:"));
  for (const timing of ordered) {
    console.log(chalk.dim(`  ${timing.label}: ${formatDuration(timing.ms)}`));
  }
  console.log();
}

function printExecutionTelemetrySummary(execution: ReviewExecutionRecord | null): void {
  const telemetry = execution?.telemetry;
  if (telemetry === null || telemetry === undefined || telemetry.transitions.length === 0) return;
  const slowest = getSlowestReviewExecutionPhase(telemetry);
  if (slowest === null) return;
  console.log(
    chalk.dim(
      `Slowest execution phase: ${slowest.phase.replaceAll("-", " ")} (${formatDuration(slowest.durationMs)}).`,
    ),
  );
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

// Init command
program
  .command("init")
  .description("Set up DiffOwl for this project")
  .action(async () => {
    await runInit();
  });

async function runInit(backendOverride?: string) {
  console.log(chalk.bold("DiffOwl Setup\n"));
  const { config, diagnostics } = await loadProjectConfigOrExit();
  const preferences = await loadReviewPreferencesOrExit();
  const { backend, source } = resolveReviewBackendPreference(
    preferences,
    backendOverride === undefined ? undefined : parseReviewBackend(backendOverride),
  );
  const currentModel = preferences.models.find((selection) => selection.backend === backend)?.model;
  console.log(`${chalk.bold("Review backend:")} ${formatReviewBackend(backend)} (${source})`);
  console.log(chalk.dim(`Local preference: ${await getReviewPreferencesPath()}`));
  const modelOptions: Parameters<typeof selectModelInteractively>[1] = {
    allowKeepCurrent: false,
    backend,
  };
  if (currentModel !== undefined) {
    modelOptions.currentModel = currentModel;
  }
  await selectModelInteractively(config, modelOptions);
  console.log(chalk.green(`✓ Config saved to ${await saveConfig(config)}`));
  if (diagnostics.some((diagnostic) => diagnostic.kind === "generated-test-excludes")) {
    console.log(
      chalk.yellow(
        'DiffOwl now reviews test files, so the old default test patterns were removed from exclude. To keep skipping tests, add "**/*.{test,spec}.*".',
      ),
    );
  }
  await enableAgentPathFromCli();
}

async function enableAgentPathFromCli(): Promise<void> {
  const projectRoot = getProjectRoot();
  if (!canSelectModelInteractively(process.stdin.isTTY, process.stdout.isTTY)) {
    console.log(chalk.dim("Skipped setup prompts (no terminal)."));
    console.log(
      chalk.dim(
        "Later: add AGENTS.md, `diffowl agent-hook install --client claude`, or `diffowl hook install`.",
      ),
    );
    return;
  }

  const clients = detectAgentClients({ projectRoot, env: process.env });
  const writeDefault = defaultWriteInstruction(agentInstructionExists(projectRoot));
  const hookDefault = defaultInstallHook(clients.claude);
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    console.log();
    const writeInstruction = await promptYesNo(
      rl,
      `Add DiffOwl instructions to AGENTS.md? ${yesNoPromptSuffix(writeDefault)} `,
      writeDefault,
    );
    const installClaudeHook = await promptYesNo(
      rl,
      `Install Claude Code session-start findings hook? ${yesNoPromptSuffix(hookDefault)} `,
      hookDefault,
    );
    const inGitRepo = await isGitRepo();
    const postCommitDefault = inGitRepo ? await isHookInstalled() : false;
    const installPostCommitHook = inGitRepo
      ? await promptYesNo(
          rl,
          `Install post-commit hook (review each commit in the background)? ${yesNoPromptSuffix(postCommitDefault)} `,
          postCommitDefault,
        )
      : false;
    printAgentPathResult(
      await enableAgentPath({
        projectRoot,
        env: process.env,
        writeInstruction,
        installHook: installClaudeHook,
      }),
    );
    if (installPostCommitHook) {
      await installPostCommitHookFromCli();
    } else if (inGitRepo) {
      console.log(chalk.dim("Skipped post-commit hook."));
    } else {
      console.log(chalk.dim("Skipped post-commit hook (not a git repository)."));
    }
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  } finally {
    rl.close();
  }
}

async function promptYesNo(
  rl: { question: (query: string) => Promise<string> },
  prompt: string,
  defaultYes: boolean,
): Promise<boolean> {
  while (true) {
    const choice = parseYesNo(await rl.question(chalk.yellow(prompt)), defaultYes);
    switch (choice.kind) {
      case "yes":
        return true;
      case "no":
        return false;
      case "invalid":
        console.log(chalk.red("Please answer y or n."));
        break;
      default: {
        const _exhaustive: never = choice;
        return _exhaustive;
      }
    }
  }
}

async function installPostCommitHookFromCli(): Promise<void> {
  const alreadyInstalled = await isHookInstalled();
  const result = await installHook();
  const command = await getHookCommand();
  const action = alreadyInstalled ? "updated" : "installed";
  console.log(chalk.green(`✓ Post-commit hook ${action}: ${result.hookPath}`));
  switch (result.kind) {
    case "git":
      break;
    case "husky":
      if (result.bridgeChanged) {
        console.log(chalk.yellow(`Commit this portable hook change: ${result.hookPath}`));
      } else {
        console.log(chalk.dim("Portable Husky bridge unchanged; local launcher refreshed."));
      }
      console.log(chalk.dim(`Machine-local launcher: ${result.launcherPath}`));
      break;
    default: {
      const _exhaustive: never = result;
      return _exhaustive;
    }
  }
  console.log(chalk.dim(`Hook Node: ${await describeNodeRuntime(command.node)}`));
  console.log(chalk.dim(`Hook Entrypoint: ${command.cli}`));
  console.log(chalk.dim("Reviews will run automatically after each commit (non-blocking)"));
  console.log(chalk.dim("Review output: .diffowl/hook.log; findings: diffowl findings"));
}

function printAgentPathResult(result: AgentPathResult): void {
  switch (result.instruction.kind) {
    case "created":
      console.log(chalk.green(`✓ Agent instructions written to ${result.instruction.path}`));
      break;
    case "updated":
      console.log(chalk.green(`✓ Agent instructions updated in ${result.instruction.path}`));
      break;
    case "skipped":
      console.log(chalk.dim("Skipped AGENTS.md instructions."));
      break;
    default: {
      const _exhaustive: never = result.instruction;
      return _exhaustive;
    }
  }

  switch (result.hook.kind) {
    case "claude":
      console.log(chalk.green(`✓ Claude Code session hook ${result.hook.action}`));
      console.log(chalk.dim(`Settings: ${result.hook.settingsPath}`));
      return;
    case "skipped":
      console.log(chalk.dim("Skipped Claude session hook."));
      return;
    default: {
      const _exhaustive: never = result.hook;
      return _exhaustive;
    }
  }
}

program
  .command("reviewers")
  .description("Set or preview automatic reviewer selection for this repository")
  .argument("[entries...]", "Ordered backend:model choices, e.g. codex:luna claude:haiku")
  .option("--author <family>", "Preview selection for an author family or model")
  .option("--reset", "Disable automatic selection and keep saved manual preferences")
  .option("--format <format>", "Output format: text or json", "text")
  .action(
    async (entries: string[], options: { author?: string; reset?: boolean; format: string }) => {
      const format = resolveReviewOutputFormat(options.format);
      try {
        if (entries.length && options.reset)
          throw new Error("Cannot pass reviewers and --reset together");
        const reviewers = options.reset
          ? []
          : entries.length
            ? parseReviewers(entries)
            : (await loadReviewPreferences()).reviewers;
        const author = await authorFamily(process.env, options.author);
        const override = process.env["DIFFOWL_MODEL"]?.trim() || undefined;
        const route = canRouteReviewer(undefined, override)
          ? selectReviewer(reviewers, author)
          : undefined;
        if (options.reset || entries.length) await saveReviewers(reviewers);
        if (format === "json") {
          console.log(
            JSON.stringify({
              reviewers,
              author,
              route: route ?? null,
              model_override: override || null,
            }),
          );
          return;
        }
        if (!reviewers.length) {
          console.log(
            "Automatic selection is off. Set it with diffowl reviewers codex:luna claude:haiku",
          );
          return;
        }
        console.log("Reviewers in preference order");
        for (const { backend, model } of reviewers)
          console.log(`  ${formatReviewer(backend, model)}`);
        if (route)
          console.log(
            `Author ${author} → ${formatReviewer(route.candidate.backend, route.candidate.model)} (${route.reason})`,
          );
        else console.log("DIFFOWL_MODEL overrides automatic selection.");
      } catch (error) {
        const failure = CliErrorSchema.parse(error);
        if (format === "json") writeJsonError(failure.message);
        else console.error(chalk.red(failure.message));
        process.exit(1);
      }
    },
  );

// Backend command
program
  .command("backend")
  .description("View or change the local review backend")
  .argument("[backend]", `Review backend: ${backendNames.join(", ")}`)
  .option("--reset", "Use the backward-compatible OpenCode default")
  .action(async (backendValue: string | undefined, options: { reset?: boolean }) => {
    if (backendValue && options.reset) {
      console.error(chalk.red("Cannot pass a backend and --reset together"));
      process.exit(1);
    }
    if (options.reset) {
      try {
        await resetReviewBackendPreference();
      } catch (error) {
        failConfigError(CliErrorSchema.parse(error));
      }
      console.log(chalk.green("✓ Backend preference reset to OpenCode default"));
      console.log(chalk.dim(`Local preference: ${await getReviewPreferencesPath()}`));
      return;
    }
    if (backendValue !== undefined) {
      let backend: ReviewBackend;
      try {
        backend = parseReviewBackend(backendValue);
      } catch {
        console.error(chalk.red(`Invalid backend: ${backendValue}`));
        console.error(chalk.dim(`Expected one of: ${backendNames.join(", ")}`));
        process.exit(1);
      }
      let path: string;
      try {
        path = await saveReviewBackendPreference(backend);
      } catch (error) {
        failConfigError(CliErrorSchema.parse(error));
      }
      console.log(chalk.green(`✓ Backend set to ${formatReviewBackend(backend)}`));
      console.log(chalk.dim(`Local preference: ${path}`));
      return;
    }

    const preferences = await loadReviewPreferencesOrExit();
    const { backend, source } = resolveReviewBackendPreference(preferences);
    const model = preferences.models.find((selection) => selection.backend === backend)?.model;
    const runtimes = await inspectReviewRuntimes();
    console.log(`${chalk.bold("Current backend:")} ${formatReviewBackend(backend)}`);
    console.log(`Preference source: ${source}`);
    console.log(`Model: ${model ?? "not selected"}`);
    for (const { backend: runtimeBackend, version, error } of runtimes) {
      if (error instanceof RuntimeUnavailableError) {
        console.log(
          `${formatReviewBackend(runtimeBackend)} runtime: unavailable (${error.message})`,
        );
        continue;
      }
      const status = version !== null ? `available (${version})` : "unavailable";
      console.log(
        `${formatReviewBackend(runtimeBackend)} runtime: ${error ? "check failed" : status}`,
      );
      if (error) {
        console.error(chalk.red(`  ${error.message}`));
        process.exitCode = 1;
      }
      if (runtimeBackend === "opencode" && version !== null) warnAboutOpenCodeVersion(version);
    }
    console.log(chalk.dim(`Local preference: ${await getReviewPreferencesPath()}`));
    exitOnceWritten();
  });

const grokBuildCmd = program
  .command("grok-build")
  .alias("cursor")
  .description("Manage Grok Build (Cursor SDK) authentication and models");

grokBuildCmd
  .command("login")
  .description("Sign in through Cursor and save a named SDK API key")
  .action(async () => {
    try {
      const { loginCursor } = await import("./cursor/auth.js");
      console.log(
        "Sign in to Cursor to create a DiffOwl API key (90 days). SDK usage is billed to your Cursor account.",
      );
      await loginCursor((url) => console.log(`Complete sign-in: ${url}`));
      console.log(chalk.green("✓ Signed in to the Cursor SDK"));
    } catch (error) {
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
      process.exitCode = 1;
    }
  });

grokBuildCmd
  .command("status")
  .description("Show Cursor SDK authentication status without credentials")
  .action(async () => {
    try {
      const { cursorAuthStatus } = await import("./cursor/auth.js");
      console.log(await cursorAuthStatus());
    } catch (error) {
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
      process.exitCode = 1;
    }
  });

grokBuildCmd
  .command("models")
  .description("List Grok Build model IDs and reasoning options for this account")
  .action(async () => {
    try {
      const { listCursorModels } = await import("./cursor/models.js");
      for (const model of await listCursorModels()) {
        const effort = model.reasoning.length ? `\t${model.reasoning.join(", ")}` : "";
        console.log(`${model.id}\t${model.name}${effort}`);
      }
    } catch (error) {
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
      for (const line of getReviewBackendFailureGuidance("cursor", error))
        console.error(chalk.dim(line));
      process.exitCode = 1;
    }
  });

// Model command
program
  .command("model")
  .description("View or change the model for the selected backend")
  .argument("[model]", "Backend-specific model id")
  .option("--reset", "Remove the selected backend's local model preference")
  .action(async (model: string | undefined, options: { reset?: boolean }) => {
    if (model && options.reset) {
      console.error(chalk.red("Cannot pass a model and --reset together"));
      process.exit(1);
    }
    const preferences = await loadReviewPreferencesOrExit();
    const { backend } = resolveReviewBackendPreference(preferences);
    if (options.reset) {
      await resetReviewBackendModel(backend);
      console.log(
        chalk.green(
          backend === "opencode"
            ? "✓ Local model preference reset (OpenCode)"
            : `✓ ${formatReviewBackend(backend)} model preference reset`,
        ),
      );
      console.log(chalk.dim("Run `diffowl model <model-id>` to choose another."));
      return;
    }

    if (model !== undefined) {
      let parsedModel: string;
      try {
        parsedModel = parseBackendModel(backend, model);
      } catch {
        const detail =
          backend === "opencode"
            ? "OpenCode model must use provider/model format"
            : `${formatReviewBackend(backend)} model must be a bare model id`;
        console.error(chalk.red(`Invalid model for ${formatReviewBackend(backend)}: ${detail}`));
        process.exit(1);
      }

      const configPath = await saveReviewBackendModel(backend, parsedModel);
      console.log(
        chalk.green(
          backend === "opencode"
            ? `✓ Model set to ${chalk.cyan(parsedModel)} (OpenCode)`
            : `✓ ${formatReviewBackend(backend)} model set to ${chalk.cyan(parsedModel)}`,
        ),
      );
      console.log(chalk.dim(`Local preference: ${configPath}`));
      if (backend === "codex") await warnCodexModelAvailability(parsedModel);
      return;
    }

    let effective;
    try {
      effective = await loadEffectiveReviewConfig();
    } catch (err) {
      if (!(err instanceof MissingModelError)) {
        console.error(
          chalk.red(`Config error: ${err instanceof Error ? err.message : String(err)}`),
        );
        process.exit(1);
      }
      const { config } = await loadProjectConfigOrExit();
      console.log(chalk.yellow(`No ${formatReviewBackend(backend)} model selected.`));
      await selectModelInteractively(config, {
        allowKeepCurrent: false,
        backend,
      });
      return;
    }
    const config = effective.config;

    console.log(formatEffectiveModel(effective.selection));
    await selectModelInteractively(config, {
      allowKeepCurrent: true,
      backend,
      currentModel: effective.selection.requestedModel,
    });
  });

program
  .command("reasoning")
  .description("View or change reasoning for the selected backend model")
  .argument("[variant]", "Backend-native reasoning variant")
  .option("--reset", "Use the backend default for the selected model")
  .action(async (variant: string | undefined, options: { reset?: boolean }) => {
    if (variant !== undefined && options.reset) {
      console.error(chalk.red("Cannot pass a reasoning variant and --reset together"));
      process.exit(1);
    }

    const preferences = await loadReviewPreferencesOrExit();
    const { backend } = resolveReviewBackendPreference(preferences);
    const normalizedVariant = variant?.trim();
    if (options.reset) {
      await resetReviewBackendReasoning(backend);
      console.log(chalk.green("✓ Reasoning preference reset to backend default"));
      console.log(chalk.dim(`Backend: ${formatReviewBackend(backend)}`));
      return;
    }

    if (normalizedVariant !== undefined) {
      try {
        const parsedVariant = parseReasoningVariant(normalizedVariant);
        const configPath = await saveReviewBackendReasoning(backend, parsedVariant);
        console.log(chalk.green(`✓ Reasoning variant set to ${chalk.cyan(parsedVariant)}`));
        console.log(chalk.dim(`Backend: ${formatReviewBackend(backend)}`));
        console.log(chalk.dim(`Local preference: ${configPath}`));
      } catch (error) {
        failConfigError(CliErrorSchema.parse(error));
      }
      return;
    }

    const selection = preferences.models.find((candidate) => candidate.backend === backend);
    if (selection === undefined) {
      failConfigError(new MissingModelError(backend));
    }
    const selectedVariant = "reasoning" in selection ? selection.reasoning?.variant : undefined;
    console.log(
      `${chalk.bold("Reasoning variant:")} ${chalk.cyan(selectedVariant ?? "backend default")}`,
    );
    console.log(chalk.dim(`Backend: ${formatReviewBackend(backend)}`));
    console.log(chalk.dim(`Model: ${selection.model}`));
  });

async function selectModelInteractively(
  config: DiffOwlConfig,
  options: { allowKeepCurrent: boolean; backend: ReviewBackend; currentModel?: string },
): Promise<void> {
  if (options.backend !== "opencode") {
    await selectNativeModelInteractively({ ...options, backend: options.backend });
    return;
  }

  if (!canSelectModelInteractively(process.stdin.isTTY, process.stdout.isTTY)) {
    console.error(
      chalk.red(
        "Interactive model selection requires a terminal. To save a model, run `diffowl backend opencode` then `diffowl model provider/model`. For one review, pass --backend opencode --model provider/model.",
      ),
    );
    process.exit(1);
  }

  const port = config.server.port;
  const spinner = ora("Querying available models from OpenCode...").start();
  let models: string[] = [];
  try {
    const { getAvailableModels } = await import("./opencode/client.js");
    models = await getAvailableModels(port, { autoStart: config.server.auto_start });
    spinner.stop();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    spinner.fail(`Failed to query models: ${message}`);
    for (const line of getOpenCodeFailureGuidance(message)) {
      console.error(chalk.dim(line));
    }
    process.exit(1);
  }

  let selectedModel = options.currentModel ?? models[0] ?? "";

  if (models.length > 0) {
    console.log(
      chalk.bold(
        options.allowKeepCurrent
          ? "\nAvailable models configured in OpenCode:"
          : "Available models configured in OpenCode:",
      ),
    );
    models.forEach((m, idx) => {
      console.log(`  ${chalk.cyan(idx + 1)}. ${m}`);
    });
    console.log();

    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    try {
      while (true) {
        const promptText = options.allowKeepCurrent
          ? `Select a model number (1-${models.length}) or press Enter to keep current: `
          : `Select a model number (1-${models.length}) [default: 1]: `;

        const selection = selectModel(
          models,
          selectedModel,
          await rl.question(chalk.yellow(promptText)),
          options.allowKeepCurrent,
        );
        if (selection.type === "kept") break;
        if (selection.type === "selected") {
          selectedModel = selection.model;
          break;
        }
        console.log(chalk.red("Invalid selection. Please enter a valid number."));
      }
    } finally {
      rl.close();
    }
  } else {
    console.error(chalk.red("\nNo active/connected providers found in OpenCode."));
    console.error(chalk.dim("Run opencode to configure a provider, then retry."));
    process.exit(1);
  }

  // Only update/save if a new model was selected or config is being initialized
  if (selectedModel !== options.currentModel || !options.allowKeepCurrent) {
    await saveReviewBackendModel("opencode", selectedModel);
    console.log(chalk.green(`✓ OpenCode model set to ${chalk.cyan(selectedModel)}`));
    console.log();
  }
}

async function selectNativeModelInteractively(options: {
  allowKeepCurrent: boolean;
  currentModel?: string;
  backend: Exclude<ReviewBackend, "opencode">;
}): Promise<void> {
  const label = formatReviewBackend(options.backend);
  const example = reviewBackends[options.backend].example;
  if (!canSelectModelInteractively(process.stdin.isTTY, process.stdout.isTTY)) {
    console.error(
      chalk.red(
        `Interactive ${label} model selection requires a terminal. Pass a model explicitly, for example \`diffowl model ${example}\`.`,
      ),
    );
    process.exit(1);
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const suffix =
        options.allowKeepCurrent && options.currentModel
          ? ` or press Enter to keep ${options.currentModel}`
          : "";
      const raw = await rl.question(chalk.yellow(`${label} model id${suffix}: `));
      if (raw.trim() === "" && options.allowKeepCurrent && options.currentModel) return;
      try {
        const model = parseBackendModel(options.backend, raw);
        await saveReviewBackendModel(options.backend, model);
        console.log(chalk.green(`✓ ${label} model set to ${chalk.cyan(model)}`));
        if (options.backend === "codex") await warnCodexModelAvailability(model);
        console.log();
        return;
      } catch {
        console.log(
          chalk.red(`Invalid ${label} model. Expected a bare model id, for example ${example}.`),
        );
      }
    }
  } finally {
    rl.close();
  }
}

async function warnCodexModelAvailability(model: string): Promise<void> {
  const {
    formatAmbiguousCodexModelWarning,
    formatMissingCodexModelWarning,
    inspectCodexModelAvailability,
  } = await import("./codex/model-availability.js");
  const availability = await inspectCodexModelAvailability(model);
  if (availability === "not-advertised") {
    console.warn(chalk.yellow(`⚠ ${formatMissingCodexModelWarning(model)}`));
  } else if (availability === "ambiguous") {
    console.warn(chalk.yellow("⚠ " + formatAmbiguousCodexModelWarning(model)));
  } else if (availability === "not-chatgpt") {
    console.warn(
      chalk.yellow(
        "⚠ Codex is not signed in with ChatGPT, which DiffOwl reviews require. The preference was saved; open `codex` and sign in with ChatGPT before reviewing.",
      ),
    );
  } else if (availability === "unverified") {
    console.warn(
      chalk.yellow(
        `⚠ Could not verify Codex model "${model}" against the current account. The preference was saved; open \`codex\` and run \`/model\` before reviewing.`,
      ),
    );
  }
}

// Hook commands
const hookCmd = program.command("hook").description("Manage git hooks");

hookCmd
  .command("install")
  .description("Install post-commit hook (non-blocking review)")
  .action(async () => {
    if (!(await isGitRepo())) {
      console.error(chalk.red("Not a git repository"));
      process.exit(1);
    }

    try {
      await installPostCommitHookFromCli();
    } catch (err) {
      console.error(chalk.red(err instanceof Error ? err.message : String(err)));
      process.exit(1);
    }
  });

hookCmd
  .command("status")
  .description("Check if the post-commit hook is installed and up to date")
  .option("--format <format>", "Output format: text or json", "text")
  .action(async (options: { format?: string }) => {
    const format = resolveReviewOutputFormat(options.format);
    const [status, pending] = await Promise.all([
      checkHookStale(),
      listPendingReviews(getDiffOwlDir()),
    ]);

    if (format === "json") {
      process.stdout.write(renderHookStatusJson(status, pending));
      return;
    }

    if (!status.installed) {
      console.log(chalk.yellow(`✗ ${status.reason ?? "Hook not installed"}`));
    } else if (status.stale) {
      console.log(chalk.yellow("⚠ Hook is installed but stale"));
      console.log(chalk.dim(`Reason: ${status.reason}`));
      console.log(chalk.dim(status.nextStep ?? "Run `diffowl hook install` to update it."));
    } else {
      console.log(chalk.green("✓ Hook is installed and up to date"));
    }

    for (const item of pending) {
      console.log(formatPendingReview(item));
    }
  });

hookCmd
  .command("uninstall")
  .description("Remove the post-commit hook")
  .action(async () => {
    if (await uninstallHook()) {
      console.log(chalk.green("✓ Hook removed"));
    } else {
      console.log(chalk.yellow("No diffowl hook found"));
    }
  });

program
  .command("hook-run", { hidden: true })
  .description("Spawn a non-blocking hook review")
  .action(async () => {
    await runHookReview();
  });

program
  .command("hook-worker", { hidden: true })
  .description("Process queued hook reviews")
  .action(async () => {
    const hookLock = process.env["DIFFOWL_HOOK_LOCK"];
    if (hookLock) {
      process.once("exit", () => releaseHookReviewLock(hookLock));
    }
    try {
      await runHookWorker();
    } catch (error) {
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
      process.exitCode = 1;
    }
    await requestCommentUpdate("review");
  });

program
  .command("comment-update-run", { hidden: true })
  .description("Update the pull request comment after the push that started this hook")
  .action(async () => {
    await requestCommentUpdate("push");
  });

program
  .command("comment-update-worker", { hidden: true })
  .description("Process requested pull request comment updates")
  .action(async () => {
    await runCommentUpdateWorker();
  });

// Agent client hooks. Distinct from the `hook` group above, which is the git post-commit hook.
const AGENT_HOOK_CLIENTS = ["claude", ...sessionClients];

const agentHookCmd = program.command("agent-hook").description("Manage agent client hooks");

agentHookCmd
  .command("install")
  .description("Show findings in Claude Code, or identify the model writing in another client")
  .requiredOption("--client <client>", `Agent client: ${AGENT_HOOK_CLIENTS.join(", ")}`)
  .action(async ({ client }: { client: string }) => {
    if (client !== "claude" && !isSessionClient(client)) {
      console.error(chalk.red(`Unsupported client: ${client}`));
      console.error(chalk.dim(`Supported clients: ${AGENT_HOOK_CLIENTS.join(", ")}`));
      process.exit(1);
    }
    try {
      // Anchor to the project root, not the invocation directory: each client loads its project
      // settings from there, so installing from a subdirectory would otherwise write a hook that
      // never runs. Same anchor the rest of the CLI uses.
      const projectRoot = getProjectRoot();
      if (client === "claude") {
        const result = await installClaudeCodeHook(projectRoot);
        console.log(chalk.green(`✓ Claude Code session hook ${result.action}`));
        console.log(chalk.dim("Client: claude"));
        console.log(chalk.dim(`Settings: ${result.settingsPath}`));
        return;
      }
      const result = await installAuthorHook(client, projectRoot);
      console.log(chalk.green(`✓ Author detection ${result.action}`));
      console.log(chalk.dim(`Client: ${client}`));
      console.log(chalk.dim(`Settings: ${result.path}`));
      console.log(chalk.dim("Start a new session in the client to load it."));
    } catch (err) {
      console.error(chalk.red(err instanceof Error ? err.message : String(err)));
      process.exit(1);
    }
  });

agentHookCmd
  .command("record", { hidden: true })
  .description("Record the model named by a client hook payload on standard input")
  .requiredOption("--client <client>", "Agent client")
  .action(async ({ client }: { client: string }) => {
    try {
      if (!isSessionClient(client)) throw new Error(`Unsupported client: ${client}`);
      await recordSessionModel(client, await text(process.stdin));
    } catch (err) {
      // The client is about to run the agent's command, and this must never stop it.
      console.error(`diffowl: ${err instanceof Error ? err.message : String(err)}`);
      // DiffOwl's own plugin is the only caller here. It tries again after a failure.
      if (client === "opencode") process.exitCode = 1;
    }
    // An empty object answers the hook without an opinion on the command's permission.
    console.log("{}");
  });

function collectEvalCaseIds(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

program
  .command("eval", { hidden: true })
  .description("Run measured review quality eval harness")
  .option("--corpus <dir>", "Corpus directory", "eval/corpus")
  .option("--case <id>", "Run specific case(s) only", collectEvalCaseIds, Array<string>())
  .option("--trials <n>", "Trials per case", "1")
  .option("--mode <mode>", "Run mode: diffowl, baseline, or both", "diffowl")
  .option("--backend <backend>", `Review backend: ${backendNames.join(", ")} (default: opencode)`)
  .option("--model <id>", "Review model override")
  .option("--depth <depth>", "Review context depth: shallow or default")
  .option("--reasoning <effort>", "Reasoning effort override")
  .option("--min-confidence <level>", "Minimum finding confidence: low, medium, or high")
  .option(
    "--focus <name>",
    "Review focus to emphasize (repeatable); overrides .diffowl.yml focus",
    collectValues,
    Array<string>(),
  )
  .option("--out <dir>", "Output directory for eval results")
  .option("--gate <path>", "Gate thresholds JSON file")
  .option("--compare <path>", "Compare results against a baseline eval-results.json")
  .option("--fail-on-regression", "Exit 1 when --compare detects regressions")
  .option("--format <format>", "Output format: text or json", "text")
  .action(async (options) => {
    process.exit(await runEvalCommand(options));
  });

// Server commands
const serverCmd = program.command("server").description("Manage the OpenCode server");

serverCmd
  .command("start")
  .description("Start the OpenCode server")
  .action(async () => {
    const config = await loadConfigOrExit();
    const spinner = ora("Starting OpenCode server...").start();
    try {
      await ensureServer(config.server.port);
      spinner.succeed(`Server running at http://127.0.0.1:${config.server.port}`);
    } catch (err) {
      spinner.fail(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

serverCmd
  .command("stop")
  .description("Stop the OpenCode server")
  .action(async () => {
    const config = await loadConfigOrExit();
    try {
      if (await stopServer(config.server.port)) {
        console.log(chalk.green("✓ Server stopped"));
      } else {
        console.log(chalk.yellow(`No OpenCode server found on port ${config.server.port}`));
      }
    } catch (error) {
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
      process.exit(1);
    }
  });

serverCmd
  .command("status")
  .description("Check if the OpenCode server is running")
  .action(async () => {
    const config = await loadConfigOrExit();
    let health;
    try {
      health = await getRunningServer(config.server.port);
    } catch (error) {
      if (error instanceof OpenCodeAccessError) {
        console.log(chalk.yellow(`✗ ${error.message}`));
        return;
      }
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
      process.exit(1);
    }
    const cliVersion = await getInstalledOpencodeVersion();
    if (!health) {
      console.log(chalk.yellow(`✗ No server on port ${config.server.port}`));
      if (cliVersion) warnAboutOpenCodeVersion(cliVersion);
      return;
    }

    console.log(chalk.green(`✓ Server running on port ${config.server.port}`));
    if (health.version) {
      console.log(`  Server version: ${health.version}`);
    }
    if (cliVersion) {
      console.log(`  CLI version: ${cliVersion}`);
    }
    if (health.version && cliVersion && health.version !== cliVersion) {
      console.log(
        chalk.yellow(
          "⚠ Version mismatch. Restart with: diffowl server stop && diffowl server start",
        ),
      );
    }
    // Restarting replaces an old server with the installed version.
    warnAboutOpenCodeVersion(cliVersion ?? health.version);
  });

function warnAboutOpenCodeVersion(version: string | undefined): void {
  const notice = openCodeUpgradeNotice(version);
  if (notice) console.log(chalk.yellow(`  ⚠ ${notice}`));
}

// Findings commands
const ACTOR_OPTION_HELP =
  "Who decided: user (needs an interactive terminal) or agent (default: user in a terminal, otherwise agent)";
const findingsCmd = program.command("findings").description("Inspect and manage durable findings");

findingsCmd
  .command("list", { isDefault: true })
  .description("List unresolved findings")
  .option("--format <format>", "Output format: text or json", "text")
  .action(async (options: { format?: string }) => {
    await loadConfigOrExit();
    const format = resolveReviewOutputFormat(options.format);
    const items = await withFindingDatabase(await getSharedDiffOwlDir(), listUnresolvedFindings);
    if (format === "json") {
      process.stdout.write(renderFindingListJson(items));
      return;
    }
    if (items.length === 0) {
      console.log(chalk.green("No unresolved findings."));
      return;
    }
    console.log(formatFindingList(items));
  });

findingsCmd
  .command("summary")
  .description("Print an aggregate summary of unresolved findings (reachable from HEAD by default)")
  .option("--format <format>", "Output format: text or json", "text")
  .option("--all", "Also include findings from commits not reachable from HEAD")
  .action(async (options: { format?: string; all?: boolean }) => {
    const format = resolveReviewOutputFormat(options.format);
    containStdoutErrors();
    // Deliberately no loadConfigOrExit() here, unlike every sibling findings subcommand: this is
    // the command invoked automatically at session start, and exiting 1 on a missing/invalid
    // .diffowl.yml would break session start in any repo the user has not configured (D-17). This
    // command reads git and SQLite only; it needs no model and no config.
    try {
      const summary = await getFindingSummary(await getSharedDiffOwlDir(), {
        cwd: getProjectRoot(),
        includeUnreachable: options.all === true,
      });
      writeFindingSummary(summary, format);
    } catch (error) {
      // getFindingSummary has its own fail-silent boundary, but it only covers what happens inside
      // it. This one covers the rest of the action — resolving the shared state directory (which
      // shells out to git, and throws on any git failure it does not recognise), rendering, and the
      // write itself — so that no path out of a session-start command is a non-zero exit.
      await reportSummaryFailure(error);
      // The published JSON contract stays total across this boundary too. getFindingSummary already
      // degrades every failure inside it to the zero-count summary, which the JSON projection duly
      // publishes, so the outer boundary must not be the single path that writes an empty buffer to
      // a consumer parsing stdout. Either way the reason is in hook.log, which is the only place
      // "0 findings" and "could not tell" are distinguishable — the same ambiguity the inner legs
      // already accept under D-17.
      //
      // Guarded, because this write is not obviously safer than the one that just failed: if the
      // try-block threw while rendering or writing, re-running the same write here would reject the
      // action and exit non-zero, which is the single outcome this whole boundary exists to
      // prevent. This catches synchronous failures only — the asynchronous ones are contained by
      // containStdoutErrors() above, which is what actually covers the EPIPE case.
      try {
        writeFindingSummary(EMPTY_FINDING_SUMMARY, format);
      } catch {
        // Both the report and its fallback are now unwritable. hook.log already has the reason.
      }
    }
  });

/**
 * The two projections of one getFindingSummary result (D-18). Neither recomputes counts,
 * reachability, or severity; both read the same value.
 *
 * The fail-silent contract from plan 01-05 is asymmetric across them on purpose. The text
 * projection is what a SessionStart hook injects verbatim, so with nothing to report it prints
 * nothing at all (D-11) — silence is the correct signal and costs zero context. The JSON
 * projection is read by a script or an MCP handler that parses stdout, so it always emits a
 * document, carrying zero counts and a null top severity when there is nothing to report; an empty
 * buffer there is a parse error, not "no findings".
 */
function writeFindingSummary(summary: FindingSummary, format: ReviewOutputFormat): void {
  if (format === "json") {
    process.stdout.write(renderFindingSummaryJson(summary));
    return;
  }
  if (!hasReportableFindings(summary)) {
    return;
  }
  console.log(formatFindingSummaryLine(summary));
}

/**
 * Contain stdout failures that a try/catch structurally cannot reach.
 *
 * When stdout is a pipe — which is the case for the SessionStart hook, and for the script and MCP
 * consumers `--format json` exists for — `process.stdout.write()` is asynchronous. If the consumer
 * closes the pipe, EPIPE arrives as an `'error'` event on the stream, not as a synchronous throw,
 * so wrapping the write in try/catch does nothing: with no listener the event becomes an uncaught
 * exception and the process still exits non-zero. Verified by hand against Node's default
 * behaviour, which reports "Unhandled 'error' event" and exits 1.
 *
 * A listener is therefore the only thing that contains it, and it must be attached before the
 * first write. Swallowing is the whole point: at this stage the summary has already been rendered
 * for a reader who is no longer there, so there is nothing left to deliver and nothing to salvage.
 *
 * Used by the session-start summary (D-17's never-fail rule) and by review text output, which is
 * printed after the review is saved. Not installed globally: in other commands a silently
 * truncated stdout would hide a real failure.
 */
function containStdoutErrors(): void {
  process.stdout.on("error", () => {
    // Deliberately total, not EPIPE-only. The contract this serves is "no path out of this command
    // is a non-zero exit", and narrowing it to one errno would leave the rest of the stream's error
    // surface — ERR_STREAM_DESTROYED, a closed fd — reaching the same uncaught handler by the same
    // route. Nothing is lost by swallowing: stdout is where a diagnostic would otherwise go.
  });
}

/** Never throws: its whole purpose is to be safe to call from the session-start path. */
async function reportSummaryFailure(
  error: Parameters<typeof logSummaryDegradation>[2],
): Promise<void> {
  try {
    // getDiffOwlDir() is the checkout-local path rather than the shared one, because the shared
    // lookup is itself a thing that can fail here. It also never creates anything, so an unwritable
    // or absent directory loses the line instead of leaving state behind in an unused repo.
    await logSummaryDegradation(getDiffOwlDir(), "findings summary could not run", error);
  } catch {
    // Nowhere left to report to. Silence is the contract.
  }
}

findingsCmd
  .command("show")
  .description("Show one finding by locator")
  .argument("<locator>", "Finding id, id prefix, or latest:N")
  .option("--review <review-id>", "Show the observation recorded by this review ID")
  .option("--format <format>", "Output format: text or json", "text")
  .action(async (locator: string, options: { review?: string; format?: string }) => {
    await loadConfigOrExit();
    const format = resolveReviewOutputFormat(options.format);
    try {
      const scope = await readLocatorScope(locator);
      const detail = await withFindingDatabase(await getSharedDiffOwlDir(), (db) =>
        requireFindingDetail(db, locator, scope, options.review),
      );
      if (format === "json") {
        process.stdout.write(renderFindingDetailJson(detail));
        return;
      }
      console.log(formatFindingDetail(detail));
    } catch (err) {
      failFindingsCommand(format, CliErrorSchema.parse(err));
    }
  });

findingsCmd
  .command("dismiss")
  .description("Dismiss a finding")
  .argument("<locator>", "Finding id, id prefix, or latest:N")
  .requiredOption("--reason <text>", "Dismissal reason")
  .option("--actor <actor>", ACTOR_OPTION_HELP)
  .option("--format <format>", "Output format: text or json", "json")
  .action(async (locator: string, options: { reason: string; actor?: string; format?: string }) => {
    await runFindingMutation(options, ({ stateDir, scope, answer }) =>
      withFindingDatabase(stateDir, (db) =>
        dismissFindingByLocator(db, locator, { ...answer, reason: options.reason }, scope),
      ),
    );
  });

findingsCmd
  .command("defer")
  .description("Defer a finding")
  .argument("<locator>", "Finding id, id prefix, or latest:N")
  .requiredOption("--reason <text>", "Deferral reason")
  .option("--actor <actor>", ACTOR_OPTION_HELP)
  .option("--format <format>", "Output format: text or json", "json")
  .action(async (locator: string, options: { reason: string; actor?: string; format?: string }) => {
    await runFindingMutation(options, ({ stateDir, scope, answer }) =>
      withFindingDatabase(stateDir, (db) =>
        deferFindingByLocator(db, locator, { ...answer, reason: options.reason }, scope),
      ),
    );
  });

findingsCmd
  .command("verify-pre-existing")
  .description("Record the same failure on the merge base and HEAD without closing the finding")
  .argument("<id>", "Full finding ID")
  .requiredOption("--base <ref>", "Base ref used for readiness")
  .requiredOption(
    "--evidence <path>",
    "JSON comparison with the tracking issue and reproduction results",
  )
  .option("--depth <depth>", "Expected review context depth: shallow or default")
  .option("--actor <actor>", ACTOR_OPTION_HELP)
  .option("--format <format>", "Output format: text or json", "json")
  .action(
    async (
      id: string,
      options: { base: string; evidence: string; depth?: string; actor?: string; format: string },
    ) => {
      const format = resolveReviewOutputFormat(options.format);
      try {
        const request: ReadinessOptions = {
          projectRoot: getProjectRoot(),
          cwd: process.cwd(),
          base: options.base,
        };
        if (options.depth !== undefined) request.depth = parseReviewContextDepth(options.depth);
        const evidence = PreExistingComparisonSchema.parse(
          JSON.parse(await readFile(options.evidence, "utf8")),
        );
        const verified = await verifyPreExistingFinding(
          request,
          id,
          evidence,
          resolveFindingActor(options.actor),
        );
        await requestCommentUpdate("findings");
        console.log(
          format === "json"
            ? JSON.stringify(verified)
            : `Verified pre-existing: ${verified.id} ${verified.issue}`,
        );
      } catch (err) {
        failFindingsCommand(format, CliErrorSchema.parse(err));
      }
    },
  );

findingsCmd
  .command("fix")
  .description("Mark a finding fixed")
  .argument("<locator>", "Finding id or id prefix")
  .requiredOption("--note <text>", "Fix note")
  .option("--verified-by <command>", "Verification command (repeatable)", collectValues, [])
  .option("--commit <ref>", "Commit that contains the fix (default: HEAD)")
  .option("--actor <actor>", ACTOR_OPTION_HELP)
  .option("--format <format>", "Output format: text or json", "json")
  .action(
    async (
      locator: string,
      options: {
        note: string;
        verifiedBy?: string[];
        commit?: string;
        actor?: string;
        format?: string;
      },
    ) => {
      const verifiedBy = options.verifiedBy ?? [];
      if (verifiedBy.length === 0) {
        failFindingsCommand(
          resolveReviewOutputFormat(options.format),
          new Error("At least one --verified-by command is required."),
        );
      }
      await runFindingMutation(options, async ({ stateDir, scope, answer }) => {
        const projectRoot = getProjectRoot();
        const named =
          options.commit === undefined
            ? null
            : { ref: options.commit, commit: await resolveCommitRef(options.commit, projectRoot) };
        return recordFix({
          stateDir,
          projectRoot,
          locator,
          scope,
          named,
          actor: answer.actor,
          note: options.note,
          verifiedBy,
        });
      });
    },
  );

findingsCmd
  .command("reopen")
  .description("Reopen a fixed or deferred finding")
  .argument("<locator>", "Finding id, id prefix, or latest:N")
  .requiredOption("--reason <text>", "Reopen reason")
  .option("--actor <actor>", ACTOR_OPTION_HELP)
  .option("--format <format>", "Output format: text or json", "json")
  .action(async (locator: string, options: { reason: string; actor?: string; format?: string }) => {
    await runFindingMutation(options, ({ stateDir, scope, answer }) =>
      withFindingDatabase(stateDir, (db) =>
        reopenFindingByLocator(db, locator, { ...answer, reason: options.reason }, scope),
      ),
    );
  });

program.parse();

async function runFindingMutation(
  options: { actor?: string; format?: string },
  mutate: (context: {
    stateDir: string;
    scope: LocatorScope;
    answer: { actor: FindingActor; commitRef: string | null };
  }) => Promise<FindingDetail>,
): Promise<void> {
  await loadConfigOrExit();
  const format = resolveReviewOutputFormat(options.format);
  try {
    const actor = resolveFindingActor(options.actor);
    const head = await readHeadCommit(getProjectRoot());
    const detail = await mutate({
      stateDir: await getSharedDiffOwlDir(),
      scope: { head },
      answer: { actor, commitRef: head },
    });
    await requestCommentUpdate("findings");
    if (format === "json") {
      process.stdout.write(renderFindingDetailJson(detail));
      return;
    }
    console.log(formatFindingDetail(detail));
  } catch (err) {
    failFindingsCommand(format, CliErrorSchema.parse(err));
  }
}

/** `latest:N` reads the newest review of this checkout's HEAD; other locators need no Git call. */
async function readLocatorScope(locator: string): Promise<LocatorScope> {
  return {
    head:
      parseLatestOrdinalLocator(locator) === null ? null : await readHeadCommit(getProjectRoot()),
  };
}

function failFindingsCommand(format: ReviewOutputFormat, err: Error): never {
  const message =
    err instanceof LocatorNotFoundError ||
    err instanceof LocatorAmbiguousError ||
    err instanceof InvalidFindingTransitionError
      ? err.message
      : err.message;
  if (format === "json") {
    writeJsonError(message);
  } else {
    console.error(chalk.red(message));
  }
  process.exit(1);
}

/**
 * Agents often leave out `--actor`, so only a terminal makes a caller the user. Like `policy
 * accept`, this stops scripts and agents without a terminal. It does not prove who typed.
 */
function resolveFindingActor(value: string | undefined): FindingActor {
  switch (value) {
    case undefined:
      return isInteractiveTerminal() ? "user" : "agent";
    case "agent":
      return "agent";
    case "user":
      if (isInteractiveTerminal()) return "user";
      throw new Error(
        "--actor user requires an interactive terminal. Agents and scripts must use --actor agent.",
      );
    default:
      throw new Error(`Invalid actor: ${value}. Expected user or agent.`);
  }
}

function collectValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}

async function loadConfigOrExit(): Promise<DiffOwlConfig> {
  return (await loadProjectConfigOrExit()).config;
}

async function loadEffectiveReviewConfigOrExit(
  overrides: Parameters<typeof loadEffectiveReviewConfig>[0],
  format: ReviewOutputFormat,
) {
  try {
    return await loadEffectiveReviewConfig(overrides);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (format === "json") {
      writeJsonError(`Config error: ${message}`);
    } else {
      console.error(chalk.red(`Config error: ${message}`));
    }
    process.exit(1);
  }
}

async function loadReviewPreferencesOrExit() {
  try {
    return await loadReviewPreferences();
  } catch (err) {
    failConfigError(CliErrorSchema.parse(err));
  }
}

function failConfigError(error: Error): never {
  console.error(chalk.red(`Config error: ${error.message}`));
  process.exit(1);
}

async function loadProjectConfigOrExit(): Promise<LoadedConfig> {
  try {
    return await loadConfigWithDiagnostics();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(chalk.red(`Config error: ${message}`));
    process.exit(1);
  }
}

function formatEffectiveModel(selection: ReviewSelection): string {
  return `${chalk.bold(`${formatReviewBackend(selection.backend)} model:`)} ${chalk.cyan(
    selection.requestedModel,
  )} ${chalk.dim(`(${selection.source.model})`)}`;
}

function printReviewExecutionDetails(
  selection: ReviewSelection,
  effectiveModel: string | null,
  jsonMode: boolean,
): void {
  if (jsonMode) return;
  console.log(chalk.dim(`Backend: ${formatReviewBackend(selection.backend)}`));
  console.log(chalk.dim(`Requested model: ${selection.requestedModel}`));
  console.log(chalk.dim(`Effective model: ${effectiveModel ?? "not reported"}`));
  console.log(
    chalk.dim(
      `Preference source: backend=${selection.source.backend}, model=${selection.source.model}`,
    ),
  );
  console.log();
}

function handleReviewInterrupt(input: {
  cancelController: AbortController;
  spinner: ReturnType<typeof ora> | null;
  jsonMode: boolean;
  message: string;
  forceExitCode: number;
}): ReturnType<typeof setTimeout> {
  input.cancelController.abort();
  try {
    input.spinner?.stop();
  } catch {}
  if (!input.jsonMode) {
    console.log(chalk.yellow(`\n${input.message}`));
  }
  return setTimeout(() => process.exit(input.forceExitCode), REVIEW_INTERRUPT_FORCE_EXIT_MS);
}

function appendReviewWarnings(message: string, warnings: readonly string[]): string {
  return warnings.length === 0 ? message : `${message} ${warnings.join(" ")}`;
}

function resolveReviewOutputFormat(
  value: Parameters<typeof parseReviewOutputFormat>[0],
): ReviewOutputFormat {
  try {
    return parseReviewOutputFormat(value);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(chalk.red(message));
    process.exit(1);
  }
}

async function failReview(
  format: ReviewOutputFormat,
  message: string,
  options: { hook?: boolean; hookCommit?: string | undefined; exitCode?: number } = {},
): Promise<never> {
  const exitCode = options.exitCode ?? 1;
  if (format === "json") {
    writeJsonError(message);
  } else {
    console.error(chalk.red(message));
  }
  if (options.hook) {
    await writeHookStatus(1, options.hookCommit, message);
    process.exit(0);
  }
  process.exit(exitCode);
}

function isInteractiveTerminal(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

async function confirmByTyping(word: string, consequence: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(chalk.yellow(`Type '${word}' ${consequence}: `))).trim() === word;
  } finally {
    rl.close();
  }
}

function parseOnOff(value: string): boolean {
  if (value !== "on" && value !== "off") throw new InvalidArgumentError("Expected on or off.");
  return value === "on";
}

function parsePullRequestNumber(value: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new InvalidArgumentError("Expected a pull request number.");
  }
  return Number(value);
}

async function emitReviewJsonSuccess(input: {
  diffOwlDir: string;
  reviewId: string;
  persisted: PersistReviewRunResult;
  suppressed: {
    outsideChangedFiles: ReviewFinding[];
    belowConfidence: number;
  };
  verbose: boolean;
  timings?: ReviewTiming[];
  usage?: ReviewUsage | null;
  selection: ReviewSelection;
  effectiveModel: string | null;
  execution?: ReviewExecutionRecord | null;
}): Promise<void> {
  const review = await getPersistedReview(input.diffOwlDir, input.reviewId);
  if (!review) {
    throw new Error(`Review ${input.reviewId} was not found in state database.`);
  }

  const findingIds = input.persisted.reconcile.observations.map((item) => item.finding.id);
  const occurrenceCounts = await loadFindingOccurrenceCounts(input.diffOwlDir, findingIds);
  const documentInput: BuildReviewJsonInput = {
    review,
    persisted: input.persisted,
    occurrenceCounts,
    suppressed: input.suppressed,
    verbose: input.verbose,
    selection: input.selection,
    effectiveModel: input.effectiveModel,
  };
  if (input.execution !== undefined) {
    documentInput.execution = input.execution;
  }
  if (input.timings !== undefined) {
    documentInput.timings = input.timings;
  }
  if (input.usage !== undefined) {
    documentInput.usage = input.usage;
  }
  const document = buildReviewJsonDocument(documentInput);
  await writeReviewJsonSuccess(document);
}
