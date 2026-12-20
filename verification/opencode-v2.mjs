// Exercise the real server, SDK, Git checkout and journal with a local model.
import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { execa } from "execa";

if (process.platform === "win32") {
  throw new Error(
    "Run this cancellation check on macOS or Linux. It requires POSIX SIGINT delivery.",
  );
}

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "diffowl-opencode-"));
const cwd = join(scratch, "repo");
const requests = [];
let receivePendingRequest;
const provider = createServer(async (request, response) => {
  let text = "";
  for await (const chunk of request) text += chunk;
  const { model, tools } = JSON.parse(text);
  requests.push({
    model,
    tools: (tools ?? []).map((tool) => tool.function.name).sort(),
    hasDiff: text.includes("price.ts"),
  });
  if (receivePendingRequest) {
    const receive = receivePendingRequest;
    receivePendingRequest = undefined;
    receive(response);
    return;
  }
  // Force one repair on the second review.
  const content =
    requests.length === 2
      ? "invalid"
      : 'FINAL_REVIEW_JSON\n{"summary":"Checked price.","findings":[]}';
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const [delta, finish_reason] of [
    [{ role: "assistant", content }, null],
    [{}, "stop"],
  ]) {
    const event = {
      id: "chatcmpl-fixture",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta, finish_reason }],
    };
    response.write("data: " + JSON.stringify(event) + "\n\n");
  }
  response.end("data: [DONE]\n\n");
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

function within(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    }),
  ]).finally(() => clearTimeout(timer));
}

try {
  const modelPort = await listen(provider);
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const env = {
    PATH: process.env.PATH,
    HOME: join(scratch, "home"),
    TMPDIR: scratch,
    XDG_DATA_HOME: join(scratch, "data"),
    XDG_CACHE_HOME: join(scratch, "cache"),
    XDG_CONFIG_HOME: join(scratch, "config"),
    XDG_STATE_HOME: join(scratch, "state"),
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_TELEMETRY: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    FIXTURE_API_KEY: "synthetic",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      providers: {
        fixture: {
          name: "Fixture",
          env: ["FIXTURE_API_KEY"],
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "http://127.0.0.1:" + modelPort + "/v1" },
          models: { "gpt-6-luna": { name: "Luna" }, "gpt-7-sol": { name: "Sol" } },
        },
      },
    }),
  };
  await mkdir(env.HOME);
  await mkdir(cwd);
  const options = { cwd, env, extendEnv: false };
  const git = (...args) =>
    execa(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=",
        ...args,
      ],
      options,
    );
  const run = (...args) => execa(process.execPath, [cli, ...args], options);
  const version = (await execa("opencode", ["--version"], options)).stdout.replace(
    /^opencode v?/,
    "",
  );
  assert.match(version, /^2\./);
  await git("init", "-b", "main");
  await writeFile(
    join(cwd, ".diffowl.yml"),
    "server:\n  port: " + port + "\n  auto_start: false\n",
  );
  await writeFile(join(cwd, ".gitignore"), ".diffowl/\n");
  await writeFile(join(cwd, "price.ts"), "export const price = 2\n");
  await git("add", ".");
  await git("commit", "-m", "initial");
  await writeFile(join(cwd, "price.ts"), "export const price = 3\n");
  await git("commit", "-am", "change price");
  const review = (depth) =>
    run(
      "review",
      "--base",
      "HEAD^",
      "--backend",
      "opencode",
      "--model",
      "fixture/luna",
      "--depth",
      depth,
      "--format",
      "json",
    );
  await run("server", "start");
  try {
    assert.ok((await run("server", "status")).stdout.includes("Server version: " + version));
    // The long-lived server also serves reviews launched from other checkouts.
    const other = join(scratch, "other");
    await mkdir(other);
    await copyFile(join(cwd, ".diffowl.yml"), join(other, ".diffowl.yml"));
    const status = await execa(process.execPath, [cli, "server", "status"], {
      ...options,
      cwd: other,
      env: { ...env, TMPDIR: other },
    });
    assert.ok(status.stdout.includes("Server version: " + version), status.stdout);
    const denied = await execa(process.execPath, [cli, "server", "status"], {
      ...options,
      env: { ...env, OPENCODE_PASSWORD: "wrong-fixture-password" },
    });
    assert.match(denied.stdout, /verify or authenticate.*OPENCODE_PASSWORD/);
    assert.doesNotMatch(denied.stdout, /No server|wrong-fixture-password/);
    for (const depth of ["default", "shallow"]) {
      const result = JSON.parse((await review(depth)).stdout).review;
      assert.equal(result.requested_model, "fixture/luna");
      assert.equal(result.effective_model, "fixture/gpt-6-luna");
      console.log("Completed", depth, result.session_id);
    }
    const nextRequest = new Promise((resolve) => (receivePendingRequest = resolve));
    const pending = review("default");
    try {
      const response = await within(
        Promise.race([
          nextRequest,
          pending.then(() => {
            throw new Error("Review completed before the provider request");
          }),
        ]),
        30_000,
        "Review did not reach the provider",
      );
      assert.equal(response.destroyed, false, "Provider response closed before interruption");
      const closed = once(response, "close");
      assert.equal(pending.kill("SIGINT"), true);
      await Promise.all([
        within(closed, 10_000, "Interrupted provider response did not close"),
        within(assert.rejects(pending, { exitCode: 130 }), 15_000, "Review did not exit"),
      ]);
      assert.equal(response.writableEnded, false, "Provider response ended normally");
      assert.ok((await run("server", "status")).stdout.includes("Server version: " + version));
    } finally {
      receivePendingRequest = undefined;
      if (pending.exitCode === null && pending.signalCode === null) pending.kill("SIGTERM");
      await pending.catch(() => {});
    }
    assert.deepEqual(
      requests.map((r) => r.tools),
      [["glob", "grep", "read"], [], [], ["glob", "grep", "read"]],
    );
    assert.ok(requests.every((r) => r.model === "gpt-6-luna" && r.hasDiff));
    const db = new DatabaseSync(join(cwd, ".diffowl", "state.db"), { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT terminal_outcome FROM review_executions ORDER BY created_at")
        .all();
      assert.deepEqual(
        rows.map((row) => row.terminal_outcome),
        ["completed", "completed", "cancelled"],
      );
    } finally {
      db.close();
    }
    assert.equal((await git("status", "--porcelain")).stdout, "");
    assert.equal((await git("worktree", "list")).stdout.split("\n").length, 1);
  } finally {
    await run("server", "stop");
  }
  assert.match((await run("server", "status")).stdout, /No server/);
  console.log("OpenCode", version, "passed review, repair, cancellation and shutdown");
} finally {
  provider.closeAllConnections();
  provider.close();
  await rm(scratch, { recursive: true, force: true });
}
