/** Bare alphabetic names can follow a model line. Other IDs stay pinned. */
export function isModelLine(model: string): boolean {
  return /^[a-z]+$/.test(model);
}

/** Only unqualified, versioned GPT model IDs establish a stable line match. */
export function gptModelLineVersion(model: string, line: string): bigint[] | null {
  const match = /^gpt-((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))*)-([a-z]+)$/.exec(model);
  if (match === null || match[2] !== line || match[1] === undefined) return null;
  return match[1].split(".").map((part) => BigInt(part));
}

/** Match stable catalog IDs only. Preview, dated, and effort suffixes require an exact ID. */
export function modelLineVersion(model: string, line: string): bigint[] | null {
  if (model.startsWith("gpt-")) return gptModelLineVersion(model, line);
  const gemini = /^gemini-(\d+(?:\.\d+)*)-([a-z]+)$/.exec(model);
  if (gemini?.[2] === line && gemini[1]) return gemini[1].split(".").map(BigInt);
  const claude = /^claude-([a-z]+)-(\d{1,3}(?:[.-]\d{1,3})?)$/.exec(model);
  if (claude?.[1] === line && claude[2]) return claude[2].split(/[.-]/).map(BigInt);
  const numbered = /^(composer|grok)-(\d+(?:\.\d+)*)$/.exec(model);
  if (numbered?.[1] === line && numbered[2]) return numbered[2].split(".").map(BigInt);
  return null;
}

export function compareModelVersions(left: readonly bigint[], right: readonly bigint[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const a = left[index] ?? 0n;
    const b = right[index] ?? 0n;
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

export function selectLatestStable<T extends { id: string; version: readonly bigint[] }>(
  candidates: readonly T[],
): { kind: "selected"; candidate: T } | { kind: "ambiguous" | "unavailable" } {
  // A multi-family catalog can reuse a name. Its unrelated release numbers cannot be ranked.
  const families = new Set(candidates.map(({ id }) => id.split("/").at(-1)?.split("-")[0]));
  if (families.size > 1) return { kind: "ambiguous" };
  let latest: T | undefined;
  let tied = false;
  for (const candidate of candidates) {
    const comparison =
      latest === undefined ? 1 : compareModelVersions(candidate.version, latest.version);
    if (comparison > 0) {
      latest = candidate;
      tied = false;
    } else if (comparison === 0 && candidate.id !== latest?.id) {
      tied = true;
    }
  }
  if (tied) return { kind: "ambiguous" };
  if (latest === undefined) return { kind: "unavailable" };
  return { kind: "selected", candidate: latest };
}
