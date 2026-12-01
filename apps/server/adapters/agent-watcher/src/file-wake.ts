import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";

export function watchForChanges(path: string, pollMs: number, signal?: AbortSignal) {
  const watchers: FSWatcher[] = [];
  let dirty = false;
  let wake: (() => void) | undefined;

  function notify() {
    dirty = true;
    wake?.();
  }

  function listen(target: string, isRelevant: (name: string | null) => boolean) {
    try {
      const watcher = watch(target, (_type, name) => {
        if (isRelevant(name)) notify();
      });
      watcher.on("error", () => {
        watcher.close();
        notify();
      });
      watchers.push(watcher);
    } catch {
      // Missing or replaced files are handled by the directory watcher and polling.
    }
  }

  const name = basename(path);
  listen(dirname(path), (entry) => entry === null || entry === name || entry === `${name}-wal`);
  listen(path, () => true);
  listen(`${path}-wal`, () => true);
  signal?.addEventListener("abort", notify, { once: true });

  return {
    async wait() {
      if (!dirty && !signal?.aborted) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => wake?.(), pollMs);
          wake = () => {
            clearTimeout(timer);
            wake = undefined;
            resolve();
          };
        });
      }
      dirty = false;
    },
    close() {
      signal?.removeEventListener("abort", notify);
      watchers.forEach((watcher) => watcher.close());
      wake?.();
    },
  };
}
