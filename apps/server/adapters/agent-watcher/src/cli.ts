import { readFileSync } from "node:fs";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { defaultDatabasePath, isWatchCursor, T3CodeWatcher } from "./index.js";
import { isObject } from "./lifecycle.js";

const usage = "Usage: watcher <probe|snapshot|watch> [--database PATH] [--aliases JSON_FILE] [--poll-ms MS] [--cursor JSON_FILE]";

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

async function write(value: unknown) {
  if (!process.stdout.write(`${JSON.stringify(value)}\n`)) await once(process.stdout, "drain");
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      database: { type: "string" },
      aliases: { type: "string" },
      "poll-ms": { type: "string" },
      cursor: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }

  const [command] = positionals;
  if (positionals.length !== 1 || (command !== "probe" && command !== "snapshot" && command !== "watch")
    || (values.cursor !== undefined && command !== "watch")) {
    throw new Error("invalid_cli_arguments");
  }

  const aliases = new Map<string, string>();
  if (values.aliases !== undefined) {
    const config = readJson(values.aliases);
    if (!isObject(config)) throw new Error("invalid_alias_map");
    for (const [project, alias] of Object.entries(config)) {
      if (typeof alias !== "string") throw new Error("invalid_alias_map");
      aliases.set(project, alias);
    }
  }

  const watcher = new T3CodeWatcher({
    databasePath: values.database ?? defaultDatabasePath,
    projectAliases: aliases,
    pollMs: values["poll-ms"] === undefined ? undefined : Number(values["poll-ms"]),
  });
  if (command === "probe") {
    const result = watcher.probe();
    await write(result);
    if (result.health !== "healthy") process.exitCode = 1;
    return;
  }
  if (command === "snapshot") {
    const snapshot = watcher.snapshot();
    await write(snapshot);
    if (!snapshot.complete) process.exitCode = 1;
    return;
  }

  const stop = new AbortController();
  const abort = () => stop.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);

  try {
    let cursor: unknown;
    if (values.cursor !== undefined) {
      cursor = readJson(values.cursor);
    } else {
      const snapshot = watcher.snapshot();
      await write({ kind: "snapshot", snapshot });
      if (!snapshot.complete) {
        process.exitCode = 1;
        return;
      }
      cursor = snapshot.cursor;
    }

    if (!isWatchCursor(cursor)) throw new Error("invalid_watch_cursor");
    for await (const update of watcher.watch(cursor, stop.signal)) await write(update);
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}

// Never print raw SQLite, JSON, arguments, or filesystem exceptions.
main().catch(() => {
  process.stderr.write(`watcher: invalid input or unavailable local resource\n${usage}\n`);
  process.exitCode = 1;
});
