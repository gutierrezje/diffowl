import { backendNames, reviewBackends, type ReviewBackend } from "./backend-selection.js";

export function inspectReviewRuntimes(
  version = (backend: ReviewBackend) => reviewBackends[backend].version(),
) {
  return Promise.all(
    backendNames.map(async (backend) => ({ backend, version: await version(backend) })),
  );
}
