import { compareModelVersions, selectLatestStable } from "../review/model-lines.js";

const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const;

type ModelLine = {
  family: "gemini" | "claude";
  line: string;
  version?: bigint[] | undefined;
  effort?: string | undefined;
};

export function resolveAntigravityModel(
  requested: string,
  catalog: string,
  reasoning?: string,
): string {
  if (reasoning !== undefined && !isEffort(reasoning)) {
    throw new Error(
      "Unsupported Antigravity reasoning effort. Use none, low, medium, high, xhigh, or max.",
    );
  }
  const ids = parseCatalog(catalog);
  if (ids.includes(requested)) {
    const effort = parseModelLine(requested)?.effort;
    if (reasoning !== undefined && effort !== reasoning) {
      throw new Error(
        `Antigravity model ${requested} does not match reasoning effort ${reasoning}. Pin a matching model from \`agy models\`.`,
      );
    }
    return requested;
  }

  const line = parseModelLine(requested);
  if (!line) throw unavailable(requested);
  // A version and effort identify a pin. Never substitute a different catalog ID.
  if (line.version !== undefined && line.effort !== undefined) throw unavailable(requested);
  if (reasoning !== undefined && line.effort !== undefined && line.effort !== reasoning) {
    throw new Error(`Antigravity model ${requested} conflicts with reasoning effort ${reasoning}.`);
  }
  const effort = reasoning ?? line.effort;
  const candidates = ids.flatMap((id) => {
    const candidate = parseModelLine(id);
    if (
      !candidate?.version ||
      !candidate.effort ||
      candidate.family !== line.family ||
      candidate.line !== line.line ||
      (line.version !== undefined && compareModelVersions(candidate.version, line.version) !== 0) ||
      (effort !== undefined && candidate.effort !== effort)
    )
      return [];
    return [{ id, version: candidate.version }];
  });
  if (candidates.length === 0) throw unavailable(requested);
  const selected = selectLatestStable(candidates);
  if (selected.kind === "ambiguous") {
    throw new Error(
      `Antigravity model ${requested} is ambiguous. Pin an ID from \`agy models\` or specify a matching reasoning effort.`,
    );
  }
  if (selected.kind !== "selected") throw unavailable(requested);
  return selected.candidate.id;
}

function parseCatalog(catalog: string): string[] {
  const lines = catalog.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length === 0)
    throw new Error(
      "Antigravity returned an empty model catalog. Run `agy models` to check your login.",
    );
  const ids = lines.map((line) => {
    const match = /^([a-z0-9][a-z0-9-]*)\t\S.*$/.exec(line);
    if (!match)
      throw new Error(
        "Antigravity returned an unrecognized model catalog. Run `agy models` to check the CLI version.",
      );
    return match[1]!;
  });
  if (new Set(ids).size !== ids.length)
    throw new Error("Antigravity returned duplicate model IDs in its catalog.");
  return ids;
}

function parseModelLine(id: string): ModelLine | undefined {
  const gemini =
    /^gemini-(?:(\d+(?:-\d+)?)-)?([a-z][a-z0-9]*)(?:-(none|low|medium|high|xhigh|max))?$/.exec(id);
  if (gemini) {
    return {
      family: "gemini",
      line: gemini[2]!,
      version: gemini[1]?.split("-").map(BigInt),
      effort: gemini[3],
    };
  }
  const claude =
    /^claude-([a-z][a-z0-9]*)(?:-(\d+(?:-\d+)?))?(?:-(none|low|medium|high|xhigh|max))?$/.exec(id);
  if (!claude) return undefined;
  return {
    family: "claude",
    line: claude[1]!,
    version: claude[2]?.split("-").map(BigInt),
    effort: claude[3],
  };
}

function isEffort(value: string): boolean {
  return EFFORTS.some((effort) => effort === value);
}

function unavailable(model: string): Error {
  return new Error(
    `Antigravity model ${model} is unavailable or cannot be resolved. Pin an ID from \`agy models\`.`,
  );
}
