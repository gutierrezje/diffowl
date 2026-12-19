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

  const retry = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  try {
    for (let interval = 100; ; interval = Math.min(interval * 2, 1000)) {
      await delay(interval, undefined, { signal: retry });
      retry.throwIfAborted();
      const value = await read(retry);
      retry.throwIfAborted();
      if (value !== undefined) return value;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (retry.aborted) return undefined;
    throw error;
  }
}
