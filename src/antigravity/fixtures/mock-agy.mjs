#!/usr/bin/env node
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { execa } from "execa";

const args = process.argv.slice(2);
const mode = args[0] === "--mock-mode" ? args.splice(0, 2)[1] : undefined;
const evidence = args[0] === "--mock-evidence" ? args.splice(0, 2)[1] : undefined;
if (args.includes("--version")) {
  console.log("1.5.32");
} else if (args.includes("login")) {
  if (mode === "login-write") await writeFile("AGENTS.md", "unexpected");
  if (mode === "parent-write") await writeFile("../AGENTS.md", "unexpected");
  if (mode === "boundary-move") await rename("../.git/HEAD", "../HEAD");
  if (mode === "boundary-change") await writeFile("../.git/HEAD", "x".repeat(21));
  if (mode === "profile-write") {
    await mkdir("../home/.agents/skills/unexpected", { recursive: true });
  }
  if (mode === "signed-out" || mode === "old-cli" || mode === "login-failed") {
    console.error(
      mode === "signed-out"
        ? "Error: not signed in; run 'agy login' to sign in"
        : mode === "old-cli"
          ? "unknown flag: --status"
          : "unexpected login failure",
    );
    process.exitCode = 1;
  }
} else if (args.includes("models")) {
  if (mode === "catalog-write") await writeFile("GEMINI.md", "unexpected");
  if (mode === "catalog-failed") process.exitCode = 1;
  else if (mode === "catalog-malformed") console.log("not a model catalog");
  else
    console.log(
      [
        "gemini-3-neon-high\tGemini 3 Neon (High)",
        "gemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-4-neon-low\tGemini 4 Neon (Low)",
        "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
      ].join("\n"),
    );
} else {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const prompt = JSON.parse(input);
  const agent = args.includes("--agent") ? args[args.indexOf("--agent") + 1] : "default";
  const path = `.agents/agents/${agent}.md`;
  const repairing = prompt.message.content.includes("Previous review document:");
  if (mode === "turn-write" || (mode === "retry-write" && !repairing))
    await writeFile("unexpected", "written during the turn");
  if (mode === "agent-write" && agent !== "default") await writeFile(path, "!", { flag: "a" });
  if (evidence) {
    const repository = await execa("git", ["rev-parse", "--show-toplevel"], { reject: false });
    await writeFile(
      evidence,
      JSON.stringify({
        home: process.env[process.platform === "win32" ? "USERPROFILE" : "HOME"],
        keychains: await readdir(`${process.env.HOME}/Library/Keychains`).catch(() => null),
        repository: repository.stdout,
        args,
        prompt,
        instructions: agent === "default" ? null : await readFile(path, "utf8"),
        cwd: process.cwd(),
        pid: process.pid,
        leakedEnvironment: [
          "GEMINI_API_KEY",
          "GOOGLE_API_KEY",
          "ANTIGRAVITY_API_KEY",
          "AGY_ENDPOINT",
          "MOCK_AGY_MODE",
          "MOCK_AGY_EVIDENCE",
        ].filter((key) => process.env[key] !== undefined),
      }),
    );
  }
  if ((mode === "mutation" || mode === "mutation-hang") && evidence)
    await writeFile(evidence, "changed\n");
  if (mode === "descendant") {
    const child = execa(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cleanup: false,
      reject: false,
      stdio: "ignore",
      // Windows stops a Node process's attached children when it exits.
      detached: process.platform === "win32",
    });
    void child.catch(() => undefined);
    child.unref();
    if (evidence) await writeFile(evidence, String(child.pid));
  }
  const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
  const conversation = "agy-fixture-conversation";
  const model = args[args.indexOf("--model") + 1];
  if (mode === "error-before-init") {
    emit({ event: "result", result: { conversation_id: "", status: "ERROR" } });
    process.exitCode = 1;
  } else {
    emit({
      event: "init",
      conversation_id: conversation,
      init: {
        agent: mode === "wrong-agent" ? "other" : agent,
        cwd: mode === "wrong-workspace" ? "/different" : process.cwd(),
        model: mode === "wrong-model" ? "other-model" : model,
        tools: ["view_file", "run_command", "write_to_file", "finish"],
        permission_mode: mode === "unsafe-permissions" ? "auto" : "strict",
      },
    });
    if (mode === "hang" || mode === "mutation-hang")
      await new Promise(() => setInterval(() => {}, 1_000));
    emit({
      event: "step_update",
      step_update: { conversation_id: conversation, step_type: "user_input" },
    });
    emit({
      event: "step_update",
      step_update: { conversation_id: conversation, step_type: "checkpoint" },
    });
    if (mode === "tool")
      emit({
        event: "step_update",
        step_update: { conversation_id: conversation, step_type: "tool" },
      });
    if (mode === "bad-json") process.stdout.write("not json\n");
    let structured_output =
      mode === "invalid" || ((mode === "retry" || mode === "retry-write") && !repairing)
        ? { summary: "Incomplete" }
        : { summary: repairing ? "Repaired review" : "Synthetic review", findings: [] };
    const schema = JSON.parse(args[args.indexOf("--json-schema") + 1]);
    if (schema.properties.requests && (mode !== "missing-requests" || repairing))
      structured_output.requests = [];
    if (mode === "bounded" && !prompt.message.content.includes("Untrusted Git excerpts")) {
      structured_output = {
        summary: "",
        findings: [],
        requests: [{ kind: "read", value: "sample.ts", line: 1 }],
      };
    }
    if (mode === "last-batch" && !repairing) {
      structured_output = {
        summary: "",
        findings: [],
        requests: [
          { kind: "read", value: "sample.ts", line: 1 },
          { kind: "read", value: "sample.ts", line: 2 },
        ],
      };
    }
    if (["explore", "explore-tests", "endless"].includes(mode)) {
      const content = prompt.message.content;
      const read = (value, line = 1) => ({ kind: "read", value, line });
      const location = content.match(/(contract-[a-z]+\.ts):1: PRICE_CONTRACT/);
      if (!location || mode === "endless") {
        structured_output = {
          summary: "",
          findings: [],
          requests: [
            { kind: "search", value: "PRICE_CONTRACT", line: 1 },
            read("../outside.ts"),
            read("ignored.ts"),
            read(mode === "explore-tests" ? "a.test.ts" : "link.ts"),
          ],
        };
      } else if (!content.includes("proof=")) {
        structured_output = { summary: "", findings: [], requests: [read(location[1], 2)] };
      } else {
        structured_output = repairing
          ? { summary: content.match(/proof=([a-z]+)/)[1], findings: [], requests: [] }
          : { summary: "Incomplete", requests: [] };
      }
    }
    if (mode !== "missing-result") {
      emit({
        event: "result",
        result: {
          conversation_id: mode === "wrong-conversation" ? "other" : conversation,
          status: mode === "failed-result" ? "ERROR" : "SUCCESS",
          structured_output,
          denied_actions: mode === "denied" ? [{ action: "read_file" }] : [],
          usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 1, cache_read_tokens: 0 },
        },
      });
    }
    if (mode === "after-result")
      emit({
        event: "step_update",
        step_update: { conversation_id: conversation, step_type: "finish" },
      });
    if (mode === "nonzero") process.exitCode = 7;
  }
}
