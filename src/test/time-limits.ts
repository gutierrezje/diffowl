import { syncBuiltinESMExports } from "node:module";
import timers, { setTimeout as delay } from "node:timers/promises";
import { onTestFinished, vi } from "vitest";

const HOUR_MS = 3_600_000;

/**
 * Limits to pass to the code under test. No test runs this long, so a slow machine cannot reach
 * one by accident. A test about a limit makes it pass with `holdTimeLimits`.
 */
export const REVIEW_LIMIT_MS = 7_200_000;
export const CLEANUP_LIMIT_MS = 14_400_000;

type TimeLimit = typeof REVIEW_LIMIT_MS | typeof CLEANUP_LIMIT_MS;
type ArmedLimit = { limit: number; pass: () => void };

/**
 * Lets a test decide when a time limit passes, instead of racing a short one against the start of
 * a process. Timers go back to normal when the test finishes.
 *
 * Covers `setTimeout` and the promise timers behind Execa's `timeout`, not `AbortSignal.timeout`.
 */
export function holdTimeLimits() {
  const armed = new Map<unknown, ArmedLimit>();
  // Code that shares one deadline between steps arms each timer with the time that is left.
  const limitFor = (ms: number) => Math.ceil(ms / HOUR_MS) * HOUR_MS;
  const start = globalThis.setTimeout;
  const stop = globalThis.clearTimeout;

  const setSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(
    // Node also attaches a promise version to the function; keep it.
    Object.assign((callback: () => void, ms = 0) => {
      const timer = start(callback, ms);
      if (ms > HOUR_MS) {
        timer.unref();
        const pass = () => {
          // Without this, the real timer would call back a second time.
          stop(timer);
          callback();
        };
        armed.set(timer, { limit: limitFor(ms), pass });
      }
      return timer;
    }, start),
  );
  const clearSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
    armed.delete(timer);
    stop(timer);
  });
  const sleep = timers.setTimeout;
  const sleepSpy = vi.spyOn(timers, "setTimeout").mockImplementation((ms = 0, value, options) => {
    if (ms <= HOUR_MS) return sleep(ms, value, options);
    return new Promise((resolve, reject) => {
      const timer = {};
      armed.set(timer, { limit: limitFor(ms), pass: () => resolve(value) });
      options?.signal?.addEventListener("abort", () => {
        armed.delete(timer);
        reject(options.signal?.reason);
      });
    });
  });
  // Execa imports the function by name, and that import only follows the spy after a sync.
  syncBuiltinESMExports();

  let finished = false;
  onTestFinished(() => {
    finished = true;
    setSpy.mockRestore();
    clearSpy.mockRestore();
    sleepSpy.mockRestore();
    syncBuiltinESMExports();
    // A test that failed early can leave a review waiting on a process. Let its limits stop both.
    for (const { pass } of armed.values()) pass();
  });

  async function passWhenArmed(limit: TimeLimit, before?: () => void): Promise<void> {
    for (;;) {
      if (finished) throw new Error("The test ended before the code waited on this limit.");
      const due = [...armed].filter(([, entry]) => entry.limit === limit);
      if (due.length > 0) {
        before?.();
        for (const [timer, entry] of due) {
          armed.delete(timer);
          entry.pass();
        }
        return;
      }
      await delay(5);
    }
  }

  return {
    /**
     * Waits until the code under test is waiting on `limit`, then makes it pass. `before` runs in
     * the same turn of the event loop, so nothing else is delivered in between.
     */
    expire(limit: TimeLimit, before?: () => void): Promise<void> {
      const passed = passWhenArmed(limit, before);
      // Rejecting stops a test that timed out from running on into the next one. A callback that
      // does not wait for the result has nothing to stop.
      passed.catch(() => {});
      return passed;
    },
  };
}

/**
 * Waits for something `running` does, however long that takes. Fails at once if `running` settles
 * first, because then it can no longer happen. A check that throws counts as "not yet". Also stops
 * when the test ends, so that a test that timed out does not run on into the next one.
 */
export async function waitDuring<T>(
  running: Promise<unknown>,
  check: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  let finished = false;
  onTestFinished(() => {
    finished = true;
  });
  let settled = false;
  void Promise.allSettled([running]).then(() => (settled = true));
  for (;;) {
    // Read this first: the check still gets to see what `running` did before it settled.
    const last = settled;
    let failure: unknown;
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch (error) {
      failure = error;
    }
    if (last) {
      // Reports why `running` failed, if it did. Otherwise the check's own error is the clue.
      await running;
      throw new Error("It settled before the expected event.", { cause: failure });
    }
    if (finished) throw new Error("The test ended before the expected event.", { cause: failure });
    await delay(5);
  }
}

/** Whether a process this one can signal still exists. */
export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Any other error, such as an invalid PID, says nothing about the process.
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}
