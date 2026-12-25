import { backendNames, reviewBackends, type ReviewBackend } from "./backend-selection.js";

/** The backend is installed, but the user's setup stops DiffOwl from running it. */
export class BackendSetupError extends Error {}

export interface ReviewRuntime {
  backend: ReviewBackend;
  version: string | null;
  /** Why the check failed or could not run. A backend that is not installed has no error. */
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
