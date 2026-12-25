import { join } from "node:path";
import { execa } from "execa";
import { childEnvironment } from "../git/environment.js";

export type HistorySource = {
  kind: "history";
  commit: string;
  repoRoot: string;
};

export async function resolveHistorySource(
  caseDir: string,
  commit: string,
): Promise<HistorySource> {
  const { stdout: repoRoot } = await git(caseDir, ["rev-parse", "--show-toplevel"]);
  const shallow = await git(repoRoot, ["rev-parse", "--is-shallow-repository"]);
  if (shallow.stdout === "true") {
    throw new Error(`Cannot use history source from shallow repository "${repoRoot}".`);
  }

  // A hexadecimal branch name can shadow an abbreviated object ID in revision syntax.
  const prefix = commit.toLowerCase();
  const objects = await git(repoRoot, ["rev-parse", `--disambiguate=${prefix}`]);
  const objectIds = objects.stdout.split(/\r?\n/).filter(Boolean);
  if (objectIds.length === 0) {
    throw new Error(`History source commit "${commit}" was not found in "${repoRoot}".`);
  }
  if (objectIds.length > 1) {
    throw new Error(`History source commit "${commit}" is ambiguous in "${repoRoot}".`);
  }

  const objectId = objectIds[0]!;
  const objectType = await git(repoRoot, ["cat-file", "-t", objectId]);
  if (objectType.stdout !== "commit") {
    throw new Error(`History source "${commit}" is not a commit object.`);
  }

  const baseRef = await mainRef(repoRoot);
  const reachable = await git(repoRoot, ["merge-base", "--is-ancestor", objectId, baseRef], {
    reject: false,
  });
  if (reachable.exitCode === 1) {
    throw new Error(`History source commit "${objectId}" is not reachable from ${baseRef}.`);
  }
  if (reachable.exitCode !== 0) {
    throw new Error(
      reachable.stderr || `Failed to check history source reachability in "${repoRoot}".`,
    );
  }

  return { kind: "history", commit: objectId, repoRoot };
}

export async function checkoutHistorySource(source: HistorySource, workDir: string): Promise<void> {
  // A local clone or worktree could expose later fixes through shared Git objects.
  // Fetch only the chosen commit's ancestry, with no tags or link back to the source.
  await git(workDir, ["init", "--quiet", "--template=", "--initial-branch=main"]);
  await git(workDir, [
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.file.allow=always",
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-write-fetch-head",
    "--no-recurse-submodules",
    source.repoRoot,
    source.commit,
  ]);
  await git(workDir, [
    "-c",
    `core.hooksPath=${join(workDir, ".git", "hooks-disabled")}`,
    "checkout",
    "--quiet",
    "--detach",
    source.commit,
  ]);
}

async function mainRef(repoRoot: string): Promise<string> {
  for (const ref of ["refs/remotes/origin/main", "refs/heads/main"]) {
    const result = await git(repoRoot, ["show-ref", "--verify", "--quiet", ref], { reject: false });
    if (result.exitCode === 0) return ref;
    if (result.exitCode !== 1)
      throw new Error(result.stderr || `Failed to read ${ref} in "${repoRoot}".`);
  }
  throw new Error(`History cases require origin/main or main in "${repoRoot}".`);
}

function git(cwd: string, args: string[], options: { reject?: boolean } = {}) {
  return execa("git", ["--no-replace-objects", ...args], {
    cwd,
    ...childEnvironment("none"),
    ...options,
  });
}
