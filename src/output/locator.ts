import type { FindingObservationRecord, FindingRecord } from "../state/types.js";
import { isAbsolute, relative } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

export class LocatorNotFoundError extends Error {
  override name = "LocatorNotFoundError";
}

export class LocatorAmbiguousError extends Error {
  override name = "LocatorAmbiguousError";

  constructor(
    readonly locator: string,
    readonly matches: string[],
  ) {
    super(`Locator ${locator} is ambiguous (${matches.length} matches).`);
  }
}

export function parseLatestOrdinalLocator(locator: string): number | null {
  const match = /^latest:(\d+)$/i.exec(locator.trim());
  if (!match) {
    return null;
  }
  const ordinal = Number.parseInt(match[1] ?? "", 10);
  if (!Number.isInteger(ordinal) || ordinal < 1) {
    throw new LocatorNotFoundError(`Invalid latest locator: ${locator}`);
  }
  return ordinal;
}

export function resolveFindingIdFromCandidates(
  locator: string,
  candidates: FindingRecord[],
): string {
  const trimmed = locator.trim();
  if (!trimmed) {
    throw new LocatorNotFoundError("Enter a finding ID, a unique ID prefix, or latest:N.");
  }
  const exact = candidates.find((finding) => finding.id === trimmed);
  if (exact) {
    return exact.id;
  }

  const prefixMatches = candidates.filter((finding) => finding.id.startsWith(trimmed));
  if (prefixMatches.length === 1) {
    return prefixMatches[0]!.id;
  }
  if (prefixMatches.length > 1) {
    throw new LocatorAmbiguousError(
      trimmed,
      prefixMatches.map((finding) => finding.id),
    );
  }

  throw new LocatorNotFoundError(`Finding locator not found: ${trimmed}`);
}

const ReportLocatorMetadata = z.object({
  diffowl: z.object({
    review_id: z.string(),
    project_root: z.string().refine(isAbsolute),
    finding_ids: z.array(z.string().nullable()).optional(),
  }),
});

export function resolveLatestOrdinalFindingId(
  ordinal: number,
  markdown: string,
  reviewId: string,
  projectRoot: string,
  observations: FindingObservationRecord[],
): string {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown);
  const unverifiable =
    "Could not verify finding numbers in the latest report. Use the fnd_ ID printed beside the finding.";
  if (!frontmatter) throw new LocatorNotFoundError(unverifiable);
  let metadata: z.output<typeof ReportLocatorMetadata>["diffowl"];
  try {
    metadata = ReportLocatorMetadata.parse(parse(frontmatter[1]!)).diffowl;
  } catch {
    throw new LocatorNotFoundError(unverifiable);
  }
  if (metadata.review_id !== reviewId) throw new LocatorNotFoundError(unverifiable);
  if (relative(projectRoot, metadata.project_root) !== "") {
    throw new LocatorNotFoundError(
      "The latest report was published from another checkout. Use the fnd_ ID printed in your report.",
    );
  }

  const headings = [
    ...markdown.matchAll(/^#### Finding (\d+)(?: \(`(fnd_[\w-]+)`\) — [^\r\n]+)?\r?$/gm),
  ];
  // For older reports we can verify the mapping only when the printed numbers
  // match the entire immutable observation sequence.
  const ids = metadata.finding_ids ?? observations.map((observation) => observation.findingId);
  if (
    headings.length < ids.length ||
    (metadata.finding_ids !== undefined && headings.length !== ids.length) ||
    headings.some(
      (heading, index) =>
        Number(heading[1]) !== index + 1 || (heading[2] ?? null) !== (ids[index] ?? null),
    )
  ) {
    throw new LocatorNotFoundError(unverifiable);
  }
  const heading = headings[ordinal - 1];
  if (heading === undefined) {
    throw new LocatorNotFoundError(`Finding ${ordinal} was not found in the latest review.`);
  }
  const id = heading[2];
  if (id === undefined)
    throw new LocatorNotFoundError(`Finding ${ordinal} has no durable identity in this report.`);
  if (!observations.some((observation) => observation.findingId === id))
    throw new LocatorNotFoundError(unverifiable);
  return id;
}
