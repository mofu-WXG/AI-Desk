import { deepEqual, equal, ok } from "node:assert/strict";
import test from "node:test";
import { createT3CodeAppProvider, isT3CodeRunningFromProcessList } from "../dist/source-app.js";
import { json, setup, until } from "./support.mjs";

test("isT3CodeRunningFromProcessList detects T3 Code app/server and ignores helpers, bridges, and ai-desk", () => {
  equal(
    isT3CodeRunningFromProcessList(
      "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)\n",
    ),
    true,
  );
  equal(
    isT3CodeRunningFromProcessList(
      "/Applications/T3 Code.app/Contents/MacOS/T3 Code\n",
    ),
    true,
  );
  equal(
    isT3CodeRunningFromProcessList(
      "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta) --require /Applications/T3 Code (Beta).app/Contents/Resources/app.asar/apps/desktop/dist-electron/compileCache.cjs /Applications/T3 Code (Beta).app/Contents/Resources/app.asar/apps/server/dist/bin.mjs --bootstrap-fd 3\n",
    ),
    true,
  );

  // Helpers, orphaned MCP bridges, resource monitor, and AI Desk itself must NOT count as T3 Code running
  const nonRunningSamples = [
    "",
    "/usr/local/bin/node /Users/wxg/.t3/projects/ai-desk/apps/server/dist/cli.js",
    "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta) /Applications/T3 Code (Beta).app/Contents/Resources/app.asar/apps/server/dist/bin.mjs acp-mcp-bridge",
    "/Applications/T3 Code (Beta).app/Contents/Frameworks/T3 Code (Beta) Helper.app/Contents/MacOS/T3 Code (Beta) Helper --type=gpu-process",
    "/Applications/T3 Code (Beta).app/Contents/Frameworks/T3 Code (Beta) Helper (Renderer).app/Contents/MacOS/T3 Code (Beta) Helper (Renderer) --type=renderer",
    "/Applications/T3 Code (Beta).app/Contents/Resources/resource-monitor/t3-resource-monitor",
    "grep T3 Code",
  ];
  equal(isT3CodeRunningFromProcessList(nonRunningSamples.join("\n")), false);
});

test("createT3CodeAppProvider tracks running -> stopped -> unknown transitions and preserves lastOkAt", async (t) => {
  let clock = Date.parse("2026-12-03T03:00:00.000Z");
  let mode = "running";
  const provider = createT3CodeAppProvider({
    pollMs: 250,
    now: () => clock,
    async readProcessList() {
      if (mode === "error") throw new Error("ps_failed");
      if (mode === "running") {
        return "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)\n";
      }
      return "/usr/local/bin/node /Users/wxg/.t3/projects/ai-desk/apps/server/dist/cli.js\n";
    },
  });
  t.after(() => provider.stop());

  provider.start();
  const runningStatus = await until(() => provider.getStatus(), (s) => s.status === "healthy");
  deepEqual(runningStatus, {
    status: "healthy",
    lastOkAt: "2026-12-03T03:00:00.000Z",
  });

  clock = Date.parse("2026-12-03T03:01:00.000Z");
  mode = "stopped";
  const stoppedStatus = await until(() => provider.getStatus(), (s) => s.status === "offline");
  deepEqual(stoppedStatus, {
    status: "offline",
    lastOkAt: "2026-12-03T03:00:00.000Z",
    reason: "t3_not_running",
  });

  mode = "error";
  const unknownStatus = await until(() => provider.getStatus(), (s) => s.status === "unknown");
  deepEqual(unknownStatus, {
    status: "unknown",
    lastOkAt: "2026-12-03T03:00:00.000Z",
    reason: "t3_probe_unavailable",
  });
});

test("GET /api/v1/health and /api/v1/desk expose sanitized sourceApp without degrading overall health", async (t) => {
  const fixture = setup(t);
  let status = {
    status: "healthy",
    lastOkAt: "2026-12-03T03:10:00.000Z",
    reason: "should_be_dropped_when_healthy",
  };
  let started = false;
  let stopped = false;
  const sourceAppProvider = {
    start() { started = true; },
    stop() { stopped = true; },
    getStatus() { return status; },
  };
  const app = await fixture.start({ sourceAppProvider });
  equal(started, true);

  const runningHealth = await json(app, "/api/v1/health");
  equal(runningHealth.components.overall, "healthy");
  deepEqual(runningHealth.components.sourceApp, {
    status: "healthy",
    lastOkAt: "2026-12-03T03:10:00.000Z",
  });

  // When T3 Code is closed, sourceApp reports offline while core service overall stays healthy
  status = {
    status: "offline",
    lastOkAt: "2026-12-03T03:10:00.000Z",
    reason: "/Applications/T3 Code (Beta).app/secret-path",
  };
  const stoppedHealth = await json(app, "/api/v1/health");
  equal(stoppedHealth.components.overall, "healthy");
  deepEqual(stoppedHealth.components.sourceApp, {
    status: "offline",
    lastOkAt: "2026-12-03T03:10:00.000Z",
    reason: "t3_not_running",
  });

  const desk = await json(app, "/api/v1/desk");
  deepEqual(desk.health.sourceApp, {
    status: "offline",
    lastOkAt: "2026-12-03T03:10:00.000Z",
    reason: "t3_not_running",
  });
  ok(!JSON.stringify([stoppedHealth, desk]).includes("/Applications/"));

  await app.close();
  equal(stopped, true);
});
