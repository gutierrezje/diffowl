import { setTimeout as delay } from "node:timers/promises";

// A new location can respond before its agents and providers have finished loading.
export async function waitForV2Value<T>(
  read: () => Promise<T | undefined>,
  signal: AbortSignal,
): Promise<T | undefined> {
  let deadline: number | undefined;
  let interval = 100;
  while (true) {
    signal.throwIfAborted();
    if (deadline !== undefined && performance.now() >= deadline) return undefined;
    const value = await read();
    signal.throwIfAborted();
    if (value !== undefined) return value;
    // Opening the location itself can take time, especially in large checkouts.
    deadline ??= performance.now() + 8000;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return undefined;
    await delay(Math.min(interval, remaining), undefined, { signal });
    interval = Math.min(interval * 2, 1000);
  }
}
