import { setTimeout as delay } from "node:timers/promises";

// Opening a location can take time. Only retries share the eight-second budget.
export async function waitForV2Value<T>(
  read: (requestSignal: AbortSignal) => Promise<T | undefined>,
  signal: AbortSignal,
): Promise<T | undefined> {
  signal.throwIfAborted();
  const first = await read(signal);
  signal.throwIfAborted();
  if (first !== undefined) return first;

  const budget = 8000;
  const deadline = performance.now() + budget;
  const retry = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
  // A busy event loop can delay the timeout callback past the deadline.
  const expired = () => {
    signal.throwIfAborted();
    return retry.aborted || performance.now() >= deadline;
  };
  try {
    for (let interval = 100; ; interval = Math.min(interval * 2, 1000)) {
      await delay(interval, undefined, { signal: retry });
      if (expired()) return undefined;
      const value = await read(retry);
      if (expired()) return undefined;
      if (value !== undefined) return value;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (retry.aborted) return undefined;
    throw error;
  }
}
