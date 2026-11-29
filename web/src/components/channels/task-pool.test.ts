import { describe, expect, it } from "vitest";

import { createTaskPool } from "./task-pool";

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe("createTaskPool", () => {
  it("runs at most `limit` tasks at once, the ones asked for first at the front", async () => {
    const started: string[] = [];
    const pending = new Map<string, () => void>();
    const pool = createTaskPool<string>(2, (key) => {
      started.push(key);
      const { promise, resolve } = deferred();
      pending.set(key, resolve);
      return promise;
    });

    for (const key of ["a", "b", "c", "d"]) pool.add(key);
    pool.add("d", { first: true });
    expect(started).toEqual(["a", "b"]);

    pending.get("a")?.();
    await flush();
    expect(started).toEqual(["a", "b", "d"]);

    pool.remove("c");
    pending.get("b")?.();
    pending.get("d")?.();
    await flush();
    expect(started).toEqual(["a", "b", "d"]);
  });

  it("never runs a key twice at once, and runs it again when asked while running", async () => {
    const started: string[] = [];
    const pending: Array<() => void> = [];
    const pool = createTaskPool<string>(3, (key) => {
      started.push(key);
      const { promise, resolve } = deferred();
      pending.push(resolve);
      return promise;
    });

    pool.add("a");
    pool.add("a");
    expect(started).toEqual(["a"]);
    pending[0]();
    await flush();
    expect(started).toEqual(["a", "a"]);
  });

  it("keeps going after a task fails, and clear drops what hasn't started", async () => {
    const started: string[] = [];
    let fail: (error: Error) => void = () => undefined;
    const pool = createTaskPool<string>(1, (key) => {
      started.push(key);
      return new Promise<void>((_, reject) => {
        fail = reject;
      });
    });

    pool.add("a");
    pool.add("b");
    pool.add("c");
    fail(new Error("offline"));
    await flush();
    expect(started).toEqual(["a", "b"]);
    pool.clear();
    fail(new Error("offline"));
    await flush();
    expect(started).toEqual(["a", "b"]);
  });
});
