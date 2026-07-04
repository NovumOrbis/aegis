/**
 * In-process per-key mutex (Promise-chain tail pattern), shared by the
 * dashboard's graph write lock (withGraphLock) and provider settings write
 * lock (withSettingsLock). Serializes concurrent critical sections for the
 * same key; different keys run independently. The map entry for a key is
 * removed once its tail settles, unless a newer call has already chained
 * onto it (checked via reference identity), so the map does not grow
 * unboundedly over a long-lived process.
 */
export interface KeyedMutex {
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
  /** Number of keys currently holding a live (unsettled or not-yet-cleaned) lock entry. Exposed for tests. */
  size(): number;
}

export function createKeyedMutex(): KeyedMutex {
  const locks = new Map<string, Promise<void>>();

  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.then(() => fn());
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    locks.set(key, tail);
    tail.finally(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return next;
  }

  return { withLock, size: () => locks.size };
}
