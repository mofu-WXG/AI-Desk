import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ComponentStatusDetail, SourceAppProvider } from "@ai-desk/shared";

const execFileAsync = promisify(execFile);

const desktopAppPattern =
  /(?:^|\/)T3 Code(?:\s*\(Beta\))?\.app\/Contents\/MacOS\/T3 Code(?:\s*\(Beta\))?(?:\s|$)/;
const serverEntryPattern =
  /(?:T3 Code(?:\s*\(Beta\))?\.app|t3code|t3-code).*apps\/server\/dist\/bin\.mjs(?:\s|$)/i;
const excludedProcessPattern =
  /acp-mcp-bridge|Helper(?:\s*\([^)]+\))?\.app\/Contents\/MacOS\/|(?:^|\s)--type=/i;

export interface T3CodeAppProviderOptions {
  pollMs?: number;
  timeoutMs?: number;
  now?: () => number;
  readProcessList?: () => Promise<string>;
}

export function isT3CodeRunningFromProcessList(psOutput: string): boolean {
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || excludedProcessPattern.test(line)) continue;
    if (desktopAppPattern.test(line) || serverEntryPattern.test(line)) {
      return true;
    }
  }
  return false;
}

async function defaultReadProcessList(timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync("ps", ["-ax", "-o", "args="], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

export function createT3CodeAppProvider(options: T3CodeAppProviderOptions = {}): SourceAppProvider {
  const pollMs = Math.max(250, Math.floor(options.pollMs ?? 2_000));
  const timeoutMs = Math.max(200, Math.floor(options.timeoutMs ?? 1_500));
  const now = options.now ?? Date.now;
  const readProcessList = options.readProcessList ?? (() => defaultReadProcessList(timeoutMs));

  let running = false;
  let generation = 0;
  let inFlight = false;
  let timer: NodeJS.Timeout | undefined;
  let lastOkAt: string | null = null;
  let status: ComponentStatusDetail = {
    status: "unknown",
    lastOkAt: null,
    reason: "t3_probe_unavailable",
  };

  function schedule(currentGen: number): void {
    if (!running || generation !== currentGen) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      void probe(currentGen);
    }, pollMs);
    timer.unref();
  }

  async function probe(currentGen: number): Promise<void> {
    if (!running || generation !== currentGen || inFlight) return;
    inFlight = true;
    try {
      const output = await readProcessList();
      if (!running || generation !== currentGen) return;
      if (isT3CodeRunningFromProcessList(output)) {
        lastOkAt = new Date(now()).toISOString();
        status = { status: "healthy", lastOkAt };
      } else {
        status = { status: "offline", lastOkAt, reason: "t3_not_running" };
      }
    } catch {
      if (!running || generation !== currentGen) return;
      status = { status: "unknown", lastOkAt, reason: "t3_probe_unavailable" };
    } finally {
      inFlight = false;
      schedule(currentGen);
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      const currentGen = ++generation;
      void probe(currentGen);
    },
    stop() {
      running = false;
      generation++;
      clearTimeout(timer);
      timer = undefined;
    },
    getStatus(): ComponentStatusDetail {
      return {
        status: status.status,
        lastOkAt: status.lastOkAt,
        ...(status.reason !== undefined ? { reason: status.reason } : {}),
      };
    },
  };
}
