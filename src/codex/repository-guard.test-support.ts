import { setTimeout as delay } from "node:timers/promises";
import { vi } from "vitest";
import * as repositoryGuard from "./repository-guard.js";

/** Slows the second snapshot, which is the check for changes after the review finishes. */
export function slowFinalCheck(ms: number, onStart?: () => void) {
  const capture = repositoryGuard.captureRepositoryState;
  let snapshots = 0;
  return vi
    .spyOn(repositoryGuard, "captureRepositoryState")
    .mockImplementation(async (directory, options) => {
      if (++snapshots === 2) {
        onStart?.();
        await delay(ms, undefined, { signal: options?.signal });
      }
      return capture(directory, options);
    });
}
