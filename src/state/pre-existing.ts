import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ensureDiffOwlDir } from "../config.js";
import type { FindingActor } from "./types.js";

const NonBlank = z.string().trim().min(1);
const Commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const Observation = z.object({ commit: Commit, observed: NonBlank }).strict();
export const PreExistingComparisonSchema = z
  .object({
    finding_id: NonBlank,
    review_id: NonBlank,
    issue: z
      .string()
      .url()
      .regex(/^https?:\/\/[^\s]+$/),
    verified_by: NonBlank,
    expected: NonBlank,
    baseline: Observation,
    head: Observation,
  })
  .strict();

const Scope = z
  .object({
    id: z.string(),
    review_id: z.string(),
    observation_id: z.number().int(),
    event_id: z.number().int().nullable(),
    status: z.enum(["open", "deferred"]),
    base_commit: Commit,
    merge_base_commit: Commit,
    head_commit: Commit,
    policy_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type PreExistingComparison = z.output<typeof PreExistingComparisonSchema>;
export type VerificationScope = z.output<typeof Scope>;
const Receipt = z
  .object({
    scope: Scope,
    actor: z.enum(["user", "agent"]),
    verified_at: z.string().datetime(),
    comparison: PreExistingComparisonSchema,
  })
  .strict();

export type PreExistingFinding = ReturnType<typeof describeVerification>;

function describeVerification({ scope, actor, verified_at, comparison }: z.output<typeof Receipt>) {
  const { finding_id, ...details } = comparison;
  return { id: finding_id, status: scope.status, actor, verified_at, ...details };
}

// A comparison attests to a specific failure. Never execute the supplied command or contact the issue tracker.
function validateComparison(scope: VerificationScope, comparison: PreExistingComparison) {
  if (comparison.finding_id !== scope.id || comparison.review_id !== scope.review_id)
    throw new Error("Evidence must match the full finding ID and its latest relevant review ID.");
  if (
    comparison.baseline.commit !== scope.merge_base_commit ||
    comparison.head.commit !== scope.head_commit ||
    scope.merge_base_commit === scope.head_commit
  )
    throw new Error("Compare the exact merge base and a distinct current HEAD.");
  if (
    comparison.baseline.observed !== comparison.head.observed ||
    comparison.head.observed === comparison.expected
  )
    throw new Error(
      "Evidence must show the same failure on the merge base and HEAD, different from the expected result.",
    );
}

// Status alone can repeat after reopening. Bind to the observation and lifecycle event as well.
function receiptPath(stateDir: string, scope: VerificationScope) {
  const key = createHash("sha256")
    .update(JSON.stringify(Scope.parse(scope)))
    .digest("hex");
  return join(stateDir, "pre-existing", `${key}.json`);
}

export async function readPreExistingFinding(stateDir: string, scope: VerificationScope) {
  const path = receiptPath(stateDir, scope);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  try {
    const receipt = Receipt.parse(JSON.parse(raw));
    if (receiptPath(stateDir, receipt.scope) !== path)
      throw new Error("Verification scope mismatch.");
    validateComparison(scope, receipt.comparison);
    return describeVerification(receipt);
  } catch (error) {
    throw new Error(`Invalid pre-existing finding verification at ${path}.`, { cause: error });
  }
}

/**
 * Every finding that was ever verified as pre-existing. A new commit, base, or policy ends a
 * verification's effect on readiness, but the bug it attests to was still in merged code.
 */
export async function listVerifiedFindingIds(stateDir: string): Promise<Set<string>> {
  const directory = join(stateDir, "pre-existing");
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Set();
    throw error;
  }
  const ids = new Set<string>();
  // One at a time: receipts accumulate for the life of the repository.
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(directory, name);
    try {
      ids.add(Receipt.parse(JSON.parse(await readFile(path, "utf8"))).scope.id);
    } catch (error) {
      throw new Error(`Invalid pre-existing finding verification at ${path}.`, { cause: error });
    }
  }
  return ids;
}

export async function recordPreExistingFinding(
  stateDir: string,
  scope: VerificationScope,
  comparison: PreExistingComparison,
  actor: FindingActor,
) {
  const receipt = Receipt.parse({
    scope,
    comparison,
    actor,
    verified_at: new Date().toISOString(),
  });
  validateComparison(scope, receipt.comparison);
  const path = receiptPath(stateDir, scope);
  await ensureDiffOwlDir(stateDir);
  await mkdir(join(stateDir, "pre-existing"), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  return describeVerification(receipt);
}
