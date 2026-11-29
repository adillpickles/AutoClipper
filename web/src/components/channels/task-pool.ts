// A small keyed work queue that runs at most `limit` tasks at once, so the channel page's
// listings don't take every connection the browser allows the API host (status polls and the
// sidebar's poll share them).

export interface TaskPool<K> {
  /** Queue `key` (moving it if it's already queued); `first` puts it at the front. */
  add(key: K, options?: { first?: boolean }): void;
  /** Drop `key` from the queue (a running task finishes on its own). */
  remove(key: K): void;
  /** Drop everything that hasn't started. */
  clear(): void;
}

/**
 * Runs `run(key)` for queued keys, at most `limit` at a time and never two for the same key at
 * once (a key queued while it runs starts again after it finishes).
 */
export function createTaskPool<K>(
  limit: number,
  run: (key: K) => Promise<void>,
): TaskPool<K> {
  const queued: K[] = [];
  const running = new Set<K>();

  function pump() {
    let index = 0;
    while (running.size < limit && index < queued.length) {
      const key = queued[index];
      if (running.has(key)) {
        index += 1;
        continue;
      }
      queued.splice(index, 1);
      running.add(key);
      void run(key)
        .catch(() => undefined)
        .finally(() => {
          running.delete(key);
          pump();
        });
    }
  }

  return {
    add(key, { first = false } = {}) {
      const at = queued.indexOf(key);
      if (at >= 0) queued.splice(at, 1);
      if (first) queued.unshift(key);
      else queued.push(key);
      pump();
    },
    remove(key) {
      const at = queued.indexOf(key);
      if (at >= 0) queued.splice(at, 1);
    },
    clear() {
      queued.length = 0;
    },
  };
}
