#!/usr/bin/env node
// Stands in for the GitHub CLI in tests. FAKE_GH_STATE names the JSON file that plays GitHub.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const statePath = process.env.FAKE_GH_STATE;
const state = JSON.parse(readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
appendFileSync(`${statePath}.log`, `${JSON.stringify(args)}\n`);

function reply(value) {
  process.stdout.write(JSON.stringify(value));
  process.exit(0);
}
function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}
// The user of this gh opened every pull request that does not name another author.
const login = "me";
const withAuthor = (pull) => ({ author: { login }, ...pull });
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

if (state.failure) fail(state.failure.message, state.failure.code);
if (args[0] === "pr" && args[1] === "view") {
  const found = state.pullRequests.find((pull) => String(pull.number) === args[2]);
  if (!found) fail("GraphQL: Could not resolve to a PullRequest (repository.pullRequest)");
  reply(withAuthor(found));
}
if (args[0] === "pr" && args[1] === "list") {
  reply(
    state.pullRequests
      .filter((pull) => pull.headRefName === flag("--head") && pull.state === "OPEN")
      .map(withAuthor),
  );
}
if (args[0] !== "api" || flag("--hostname") !== "github.com") fail(`unexpected call: ${args}`);

const method = flag("--method") ?? "GET";
const endpoint = args.find((arg) => arg === "user" || arg.startsWith("repos/"));
const repo = "repos/acme/shop";
if (method !== "GET" && state.writeFailure) fail(state.writeFailure);
if (endpoint === "user") reply({ id: state.userId, login });
if (endpoint === repo) reply({ private: state.private });
if (endpoint.startsWith(`${repo}/git/ref/heads/`)) {
  reply({ object: { sha: state.branches[endpoint.slice(`${repo}/git/ref/heads/`.length)] } });
}
if (method === "GET" && endpoint === `${repo}/issues/7/comments?per_page=100`) {
  if (flag("--jq") !== ".[] | {id, body, user}") fail(`unexpected call: ${args}`);
  // Lets a test change GitHub in the middle of a publish.
  if (state.afterListingComments) {
    writeFileSync(statePath, JSON.stringify({ ...state, ...state.afterListingComments }));
  }
  // One comment per page, so a reader that stops at the first page fails.
  const pages = args.includes("--paginate") ? state.comments : state.comments.slice(0, 1);
  process.stdout.write(pages.map((comment) => `${JSON.stringify(comment)}\n`).join(""));
  process.exit(0);
}
const { body } = JSON.parse(readFileSync(0, "utf8"));
if (method === "POST" && endpoint === `${repo}/issues/7/comments`) {
  state.comments.push({ id: 100 + state.comments.length, body, user: { id: state.userId } });
} else if (method === "PATCH") {
  const id = Number(endpoint.slice(`${repo}/issues/comments/`.length));
  state.comments.find((comment) => comment.id === id).body = body;
} else {
  fail(`unexpected call: ${args}`);
}
writeFileSync(statePath, JSON.stringify(state));
reply({ html_url: "https://github.com/acme/shop/pull/7#issuecomment-1" });
