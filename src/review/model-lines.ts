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

/** A provider's native alias wins. Only rank stable versions of the same family. */
export function selectModelLine<
  T extends {
    id: string;
    alias?: string | undefined;
    aliases?: readonly string[] | undefined;
    released?: number;
  },
>(
  line: string,
  catalog: readonly T[],
  versionOf: (id: string, line: string) => bigint[] | null = modelLineVersion,
): { kind: "selected"; model: string; candidate: T } | { kind: "ambiguous" | "unavailable" } {
  // Some catalogs expose two native identifiers (e.g. Codex id and model).
  // Both must agree on one model. Alternate names only apply if neither ID matches.
  const ids = catalog.filter(({ id, alias }) => id === line || alias === line);
  const exact = ids.length ? ids : catalog.filter(({ aliases }) => aliases?.includes(line));
  const native = exact.at(-1);
  if (native) {
    if (exact.some(({ id }) => id !== native.id)) return { kind: "ambiguous" };
    return { kind: "selected", model: line, candidate: native };
  }

  const matches = catalog.flatMap((candidate) => {
    const version = versionOf(candidate.id, line);
    return version ? [{ candidate, version }] : [];
  });
  let latest = matches[0];
  if (!latest) return { kind: "unavailable" };
  const families = new Set(
    matches.map(({ candidate }) => candidate.id.split("/").at(-1)?.split("-")[0]),
  );
  if (families.size > 1) return { kind: "ambiguous" };
  // Release dates are comparable only when every matching model has one.
  const dated = matches.every(({ candidate }) => (candidate.released ?? 0) > 0);
  let tied = false;
  for (const match of matches) {
    const comparison = dated
      ? match.candidate.released! - latest.candidate.released!
      : compareModelVersions(match.version, latest.version);
    if (comparison > 0) {
      latest = match;
      tied = false;
    } else if (comparison === 0 && match.candidate.id !== latest.candidate.id) {
      tied = true;
    }
  }
  if (tied) return { kind: "ambiguous" };
  return { kind: "selected", model: latest.candidate.id, candidate: latest.candidate };
}
