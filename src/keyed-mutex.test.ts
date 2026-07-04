import { describe, it, expect } from "vitest";
import { createKeyedMutex } from "./keyed-mutex.js";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createKeyedMutex", () => {
  it("serializes two calls for the same key (second does not start until first resolves)", async () => {
    const mutex = createKeyedMutex();
    const order: string[] = [];
    const d1 = deferred<void>();

    const p1 = mutex.withLock("k", async () => {
      order.push("start1");
      await d1.promise;
      order.push("end1");
    });
    const p2 = mutex.withLock("k", async () => {
      order.push("start2");
    });

    // p2's body must not have started yet — it's queued behind p1.
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["start1"]);

    d1.resolve();
    await Promise.all([p1, p2]);
    expect(order).toEqual(["start1", "end1", "start2"]);
  });

  it("runs different keys concurrently (no cross-key serialization)", async () => {
    const mutex = createKeyedMutex();
    const order: string[] = [];
    const dA = deferred<void>();

    const pA = mutex.withLock("a", async () => {
      order.push("startA");
      await dA.promise;
      order.push("endA");
    });
    const pB = mutex.withLock("b", async () => {
      order.push("startB");
    });

    await pB; // key "b" is independent, resolves without waiting on "a"
    expect(order).toEqual(["startA", "startB"]);

    dA.resolve();
    await pA;
    expect(order).toEqual(["startA", "startB", "endA"]);
  });

  it("removes the map entry after the critical section completes (no leak for a single caller)", async () => {
    const mutex = createKeyedMutex();
    expect(mutex.size()).toBe(0);
    await mutex.withLock("k", async () => "done");
    // Allow the .finally() cleanup microtask to run.
    await new Promise((r) => setTimeout(r, 0));
    expect(mutex.size()).toBe(0);
  });

  it("does not delete a lock a later waiter is still relying on (3+ concurrent callers)", async () => {
    const mutex = createKeyedMutex();
    const order: string[] = [];
    const d1 = deferred<void>();
    const d2 = deferred<void>();

    const p1 = mutex.withLock("k", async () => {
      order.push("1-start");
      await d1.promise;
      order.push("1-end");
    });
    const p2 = mutex.withLock("k", async () => {
      order.push("2-start");
      await d2.promise;
      order.push("2-end");
    });
    const p3 = mutex.withLock("k", async () => {
      order.push("3-start");
    });

    // While call 1 is in flight, the map must still hold an entry for "k" —
    // deleting it here would let a hypothetical new call jump the queue.
    await new Promise((r) => setTimeout(r, 10));
    expect(mutex.size()).toBe(1);

    d1.resolve();
    await new Promise((r) => setTimeout(r, 10));
    // Call 2 now in flight; entry must still be present for call 3 to queue behind it.
    expect(mutex.size()).toBe(1);

    d2.resolve();
    await Promise.all([p1, p2, p3]);
    await new Promise((r) => setTimeout(r, 0));

    expect(order).toEqual(["1-start", "1-end", "2-start", "2-end", "3-start"]);
    expect(mutex.size()).toBe(0);
  });

  it("still releases the lock and cleans up when the critical section throws", async () => {
    const mutex = createKeyedMutex();
    await expect(
      mutex.withLock("k", async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");

    await new Promise((r) => setTimeout(r, 0));
    expect(mutex.size()).toBe(0);

    // A subsequent call for the same key must not be permanently blocked.
    const result = await mutex.withLock("k", async () => "recovered");
    expect(result).toBe("recovered");
  });

  it("propagates the critical section's return value and rejection independently per call", async () => {
    const mutex = createKeyedMutex();
    const ok = await mutex.withLock("k", async () => 42);
    expect(ok).toBe(42);

    await expect(mutex.withLock("k", async () => { throw new Error("first fails"); })).rejects.toThrow("first fails");

    // A failed call must not poison the chain for the next call on the same key.
    const next = await mutex.withLock("k", async () => "still works");
    expect(next).toBe("still works");
  });
});
