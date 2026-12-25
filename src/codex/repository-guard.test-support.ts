import { onTestFinished, vi } from "vitest";
import * as repositoryGuard from "./repository-guard.js";

/** Runs `action` when the check for changes after the review starts, and holds the check until then. */
export function duringFinalCheck(action: () => void | Promise<void>): void {
  const capture = repositoryGuard.captureRepositoryState;
  let snapshots = 0;
  const spy = vi
    .spyOn(repositoryGuard, "captureRepositoryState")
    .mockImplementation(async (directory, options) => {
      if (++snapshots === 2) await action();
      return capture(directory, options);
    });
  onTestFinished(() => spy.mockRestore());
}
