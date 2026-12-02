import { z } from "zod";
import { getOpenCodeFailureGuidance } from "../opencode/guidance.js";
import type { ReviewBackend } from "./backend-selection.js";

const RpcFailureSchema = z.object({
  rpcError: z.object({ message: z.string() }),
});
const CodexErrorKindSchema = z.object({ codexErrorInfo: z.string() });
const CodexReviewKindSchema = z.object({ kind: z.string() });
const ClaudeModelRejectionPattern =
  /\b(?:unsupported model|unknown model|invalid model|(?:the )?(?:requested )?model(?:\s+(?:"[\w./:+-]+"|'[\w./:+-]+'|`[\w./:+-]+`|[\w./:+-]+))?\s+(?:(?:is|was)\s+)?(?:unknown|unsupported|invalid|not found|rejected|not supported))\b/;

export function getReviewBackendFailureGuidance<Failure>(
  backend: ReviewBackend,
  error: Failure,
): string[] {
  const message = searchableErrorText(error);
  if (backend === "opencode") return getOpenCodeFailureGuidance(message);

  const normalized = message.toLowerCase();
  if (backend === "claude") {
    // The integrity error lists repository paths, which can contain any keyword below.
    if (normalized.startsWith("repository changed during claude review")) {
      return [
        "The repository changed during the Claude review, so the review was rejected.",
        "Inspect the listed paths, then retry once the working tree is stable.",
      ];
    }
    if (
      normalized.includes("executable was not found") ||
      normalized.includes("command not found") ||
      normalized.includes("enoent")
    ) {
      return [
        "Claude Code CLI is not installed.",
        "Install Claude Code and ensure `claude` is on PATH, then retry.",
      ];
    }
    if (/auth|not logged in|unauthenticated|login expired/.test(normalized)) {
      return [
        "Claude Code authentication is missing or expired.",
        "Run `claude auth login`, then retry.",
      ];
    }
    if (ClaudeModelRejectionPattern.test(normalized)) {
      return [
        "Claude rejected the selected model.",
        "Confirm a valid Claude model alias or id, then save it with `diffowl model <model-id>`.",
      ];
    }
    return [
      "Claude Code review failed.",
      "Run `claude --version` and `claude auth login` to verify the local runtime, then retry.",
    ];
  }
  if (backend === "cursor") {
    if (/auth|api.?key|\b401\b|\b403\b/.test(normalized)) {
      return [
        "Cursor SDK authentication is missing or expired.",
        "Run `diffowl cursor login`, or set CURSOR_API_KEY. Cursor CLI login is separate.",
      ];
    }
    if (normalized.includes("model")) {
      return [
        "Check the Cursor model with `diffowl cursor models`, then save it with `diffowl model <model-id>`.",
      ];
    }
    return [
      "Cursor SDK review failed. Check `diffowl cursor status` and the error above, then retry.",
    ];
  }
  if (CodexReviewKindSchema.safeParse(error).data?.kind === "input-too-large") {
    return [
      "The review input is too large for Codex, even after omitting supplemental context.",
      "Review a smaller change (split it into smaller commits or a narrower range), or rerun with `--backend <backend>` for a provider that accepts larger inputs. `--depth shallow` truncates the diff and does not establish readiness coverage.",
    ];
  }
  const errorKind = CodexErrorKindSchema.safeParse(error).data?.codexErrorInfo;
  if (errorKind === "usageLimitExceeded" || /usage limit|quota exceeded/.test(normalized)) {
    return [
      "Codex usage limit reached.",
      "Open `codex` and run `/status` to check remaining usage and reset time, then retry after the limit resets.",
    ];
  }
  if (errorKind === "rateLimitExceeded" || normalized.includes("rate limit")) {
    return ["Codex is temporarily rate limited. Wait briefly, then retry the review."];
  }
  if (
    normalized.includes("executable was not found") ||
    normalized.includes("command not found") ||
    normalized.includes("enoent")
  ) {
    return [
      "Codex runtime is not installed.",
      "Install the Codex CLI and ensure `codex` is on PATH, then retry.",
    ];
  }
  if (normalized.includes("not authenticated") || normalized.includes("authentication")) {
    return ["Codex authentication is missing.", "Open `codex`, sign in with ChatGPT, then retry."];
  }
  if (
    normalized.includes("protocol") ||
    normalized.includes("compatibility") ||
    normalized.includes("generation failed")
  ) {
    return [
      "Codex runtime is incompatible with this DiffOwl adapter.",
      "Update the Codex CLI, then retry. If the failure remains, install a supported Codex CLI version.",
    ];
  }
  if (
    normalized.includes("model") &&
    (normalized.includes("unsupported") ||
      normalized.includes("unknown") ||
      normalized.includes("not found") ||
      normalized.includes("invalid"))
  ) {
    return [
      "Codex rejected the selected model.",
      "Run `codex` to confirm an available model, then save it with `diffowl model <model-id>`.",
    ];
  }
  return ["Codex review failed. Run `codex` directly to verify the local runtime, then retry."];
}

function searchableErrorText<Failure>(error: Failure): string {
  const primary = error instanceof Error ? error.message : String(error);
  const parsed = RpcFailureSchema.safeParse(error);
  return parsed.success ? `${primary}\n${parsed.data.rpcError.message}` : primary;
}
