import { closeSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { execa } from "execa";

const args = process.argv.slice(2);
JSON.parse(args[args.indexOf("--json-schema") + 1]);
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
if (process.env.MOCK_CLAUDE_EVIDENCE) {
  await writeFile(
    process.env.MOCK_CLAUDE_EVIDENCE,
    JSON.stringify({
      args,
      prompt,
      pid: process.pid,
      windowsEnvironment: {
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
      },
      cloudEnvironment: {
        CLAUDE_SESSION_INGRESS_TOKEN_FILE: process.env.CLAUDE_SESSION_INGRESS_TOKEN_FILE,
        CLAUDE_CODE_REMOTE: process.env.CLAUDE_CODE_REMOTE,
        CLAUDE_CODE_REMOTE_SESSION_ID: process.env.CLAUDE_CODE_REMOTE_SESSION_ID,
      },
    }),
  );
}
const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const repairing =
  prompt.includes("previous review document failed schema validation") &&
  prompt.includes("Synthetic local context");
const mode = process.env.MOCK_CLAUDE_MODE;
if (mode === "windows-missing-runtime") {
  process.stderr.write(
    "'claude' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n",
  );
  process.exit(1);
}
if (mode?.startsWith("descendant")) {
  const child = execa(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: false,
    cleanup: false,
    reject: false,
    stdio:
      mode === "descendant"
        ? "ignore"
        : mode === "descendant-stderr"
          ? ["ignore", "ignore", "inherit"]
          : "inherit",
  });
  void child.catch(() => undefined);
  child.unref();
  await writeFile(
    process.env.MOCK_CLAUDE_EVIDENCE,
    JSON.stringify({ pid: process.pid, descendant: child.pid }),
  );
}
if (mode?.startsWith("mutation-")) await writeFile("sample.ts", "mutation\n");
if (mode === "cleanup-failure") await rm(".git", { recursive: true, force: true });
if (mode === "mutation-protocol" || mode === "cleanup-failure") {
  process.stdout.write("invalid protocol\n");
  process.exit(0);
}
const output =
  mode === "mutation-invalid" ||
  mode === "invalid" ||
  ((mode === "retry" || mode === "retry-cache-unknown") && !repairing)
    ? { summary: "Incomplete review" }
    : { summary: repairing ? "Repaired review" : "Synthetic review", findings: [] };
emit({
  type: "system",
  subtype: "init",
  session_id: "claude-fixture-session",
  model: "claude-sonnet-fixture",
  tools: mode === "unsafe-startup" ? ["Read", "Bash"] : ["Read", "Glob", "Grep"],
  mcp_servers: [],
  plugins: [],
});
if (
  mode === "hang" ||
  mode === "descendant-pipe-hang" ||
  mode === "mutation-timeout" ||
  mode === "mutation-cancel"
)
  await new Promise(() => setInterval(() => {}, 1_000));
if (process.env.MOCK_CLAUDE_MODE === "unsafe-tool")
  emit({
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "Edit", input: {} }] },
  });
if (mode === "mutation") await writeFile("sample.ts", "mutation\n");
if (mode === "fallback-model")
  emit({
    type: "assistant",
    message: { model: "claude-opus-fixture", content: [] },
  });
if (mode === "last-assistant-model-unknown") {
  emit({
    type: "assistant",
    message: { model: "claude-opus-fixture", content: [] },
  });
  emit({ type: "assistant", message: { content: [] } });
}
const usage = {
  input_tokens: 10,
  output_tokens: 5,
  cache_read_input_tokens: 10,
  cache_creation_input_tokens: 3,
};
if (mode === "usage-cache-omitted") {
  delete usage.cache_read_input_tokens;
  delete usage.cache_creation_input_tokens;
}
if (mode === "usage-cache-null" || (mode === "retry-cache-unknown" && !repairing)) {
  usage.cache_read_input_tokens = null;
  usage.cache_creation_input_tokens = null;
}
if (mode === "usage-cache-zero") {
  usage.cache_read_input_tokens = 0;
  usage.cache_creation_input_tokens = 0;
}
if (mode === "usage-cache-string") usage.cache_read_input_tokens = "10";
if (mode === "usage-cache-negative") usage.cache_creation_input_tokens = -3;
if (mode !== "missing-result")
  emit({
    type: "result",
    subtype: "success",
    is_error: mode === "authentication",
    result: mode === "authentication" ? "Login expired" : undefined,
    session_id: "claude-fixture-session",
    structured_output: output,
    modelUsage:
      mode === "fallback-model" ||
      mode === "ambiguous-model" ||
      mode === "last-assistant-model-unknown"
        ? { "claude-sonnet-fixture": {}, "claude-opus-fixture": {} }
        : mode === "remapped-model"
          ? { "claude-opus-fixture": {} }
          : { "claude-sonnet-fixture": {} },
    usage,
    total_cost_usd: 0.001,
  });
if (mode === "after-result") emit({ type: "assistant", message: { content: [] } });
if (mode === "nonzero") process.exitCode = 7;
if (mode === "slow-exit") {
  // Exits only when the test says so. The handler must exist before the test can see stdout close.
  process.once("SIGUSR2", () => process.exit(0));
  closeSync(1);
  await new Promise(() => setInterval(() => {}, 1_000));
}
