import { backendNames, reviewBackends, type ReviewBackend } from "./backend-selection.js";

export interface ReviewRuntime {
  backend: ReviewBackend;
  version: string | null;
  /** Why the check itself failed. A backend that is not installed has no error. */
  error?: Error;
}

export function inspectReviewRuntimes(
  version: (backend: ReviewBackend) => Promise<string | null> = (backend) =>
    reviewBackends[backend].version(),
): Promise<ReviewRuntime[]> {
  return Promise.all(
    backendNames.map((backend) =>
      version(backend).then(
        (installed) => ({ backend, version: installed }),
        (error: Error) => ({ backend, version: null, error }),
      ),
    ),
  );
}
