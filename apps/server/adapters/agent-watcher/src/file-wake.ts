import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";

export function watchForChanges(path: string, pollMs: number, signal?: AbortSignal) {
  const watchers = new Map<string, FSWatcher>();
  let closed = false;
  let dirty = false;
  let wake: (() => void) | undefined;

  const name = basename(path);
  const directory = dirname(path);
  const walPath = `${path}-wal`;

  function notify() {
    dirty = true;
    wake?.();
  }

  function detach(target: string, watcher: FSWatcher) {
    if (watchers.get(target) === watcher) watchers.delete(target);
    watcher.close();
  }

  function listen(target: string, isRelevant: (entry: string | null) => boolean, reattachOnRename = false) {
    if (closed || watchers.has(target)) return;
    try {
      const watcher = watch(target, (eventType, entry) => {
        if (reattachOnRename && eventType === "rename") detach(target, watcher);
        if (isRelevant(entry)) {
          if (target === directory) ensureFileWatchers();
          notify();
        }
      });
      watcher.on("error", () => {
        detach(target, watcher);
        notify();
      });
      watchers.set(target, watcher);
    } catch {
      // Missing or replaced files are handled by the directory watcher and polling.
    }
  }

  function ensureFileWatchers() {
    listen(path, () => true, true);
    listen(walPath, () => true, true);
  }

  listen(directory, (entry) => entry === null || entry === name || entry === `${name}-wal`);
  ensureFileWatchers();
  signal?.addEventListener("abort", notify, { once: true });

  return {
    async wait() {
      ensureFileWatchers();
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
      closed = true;
      signal?.removeEventListener("abort", notify);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
      wake?.();
    },
  };
}
