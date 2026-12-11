import { deepEqual, equal, match, ok } from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { json, setup } from "./support.mjs";

const indexHtml = "<!doctype html><title>AI Desk fixture</title>";
const appJs = 'console.log("AI Desk fixture");';
const iconSvg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const outsideContent = "synthetic content outside the UI build";

function buildFixture(directory) {
  const dist = join(directory, "dist");
  const assets = join(dist, "assets");
  mkdirSync(assets, { recursive: true });
  writeFileSync(join(dist, "index.html"), indexHtml);
  writeFileSync(join(dist, "favicon.svg"), iconSvg);
  writeFileSync(join(assets, "app.js"), appJs);
  return { dist, assets };
}

function rawGet(app, path) {
  // Send the path verbatim so no client-side URL parser removes dot segments.
  return new Promise((resolve, reject) => {
    get({ hostname: "127.0.0.1", port: app.server.address().port, path }, (res) => {
      res.setEncoding("utf8");
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ statusCode: res.statusCode, headers: res.headers, body }));
      res.on("error", reject);
    }).on("error", reject);
  });
}

async function assertNotFound(app, path) {
  const response = await app.inject(path);
  equal(response.statusCode, 404, path);
  match(response.headers["content-type"], /^application\/json\b/);
  deepEqual(response.json(), { error: "not_found" });
}

test("UI routes serve the SPA and static files on loopback with safe response headers", async (t) => {
  const fixture = setup(t);
  const { dist } = buildFixture(fixture.directory);
  const app = await fixture.start({ uiDistDir: dist });

  const root = await app.inject("/");
  equal(root.statusCode, 302);
  equal(root.headers.location, "/desk");

  const files = [
    ...["/desk", "/desk/", "/console", "/console/"].map((path) => [path, "text/html; charset=utf-8", indexHtml]),
    ["/assets/app.js", "text/javascript; charset=utf-8", appJs],
    ["/assets/app%2Ejs?version=1", "text/javascript; charset=utf-8", appJs],
    ["/favicon.svg", "image/svg+xml", iconSvg],
  ];
  for (const [path, type, body] of files) {
    const response = await app.inject(path);
    equal(response.statusCode, 200, path);
    equal(response.body, body);
    equal(response.headers["content-type"], type);
    equal(response.headers["cache-control"], "no-store");
    equal(response.headers["x-content-type-options"], "nosniff");
  }

  for (const path of ["/", "/desk", "/console/", "/assets/app.js", "/favicon.svg"]) {
    const denied = await app.inject({ url: path, headers: { host: "invalid.example" } });
    equal(denied.statusCode, 403, path);
    deepEqual(denied.json(), { error: "loopback_required" });
  }
  await assertNotFound(app, "/api/v1/unknown");
});

test("console hash navigation does not enable a static fallback for server subpaths", async (t) => {
  const fixture = setup(t);
  const { dist } = buildFixture(fixture.directory);
  const app = await fixture.start({ uiDistDir: dist });

  for (const path of ["/console/dashboard", "/console/dev/runs", "/console/..%2fetc/passwd"]) {
    const response = await rawGet(app, path);
    equal(response.statusCode, 404, path);
    match(response.headers["content-type"], /^application\/json\b/);
    deepEqual(JSON.parse(response.body), { error: "not_found" }, path);
  }
});

test("UI assets reject traversal, malformed paths, non-files and symlinks outside the build", async (t) => {
  const fixture = setup(t);
  const { dist, assets } = buildFixture(fixture.directory);
  const outside = `${dist}-outside`;
  mkdirSync(outside);
  writeFileSync(join(outside, "private.js"), outsideContent);
  symlinkSync(join(outside, "private.js"), join(assets, "linked.js"));
  symlinkSync(outside, join(assets, "linked"));
  symlinkSync(join(outside, "private.js"), join(dist, "favicon.ico"));
  mkdirSync(join(assets, "directory.js"));
  writeFileSync(join(assets, "app.js.map"), "{}");
  writeFileSync(join(dist, "notes.json"), "{}");
  const app = await fixture.start({ uiDistDir: dist });

  for (const path of [
    "/assets/nested/../app.js",
    "/assets/nested/%2e%2e/app.js",
    "/assets/nested%2f..%2fapp.js",
    "/assets/../../dist-outside/private.js",
    "/assets/%2e%2e/%2e%2e/dist-outside/private.js",
    "/assets/..%5c..%5cdist-outside%5cprivate.js",
    "/assets/app.js%00",
    `/assets${dist}/bad%ZZ.js`,
    "/assets/linked.js",
    "/assets/linked/private.js",
    "/assets/directory.js",
    "/assets/app.js.map",
    "/favicon.ico",
    "/notes.json",
  ]) {
    const response = await rawGet(app, path);
    ok(response.statusCode === 404 || response.statusCode === 400, `${path}: ${response.statusCode}`);
    match(response.headers["content-type"], /^application\/json\b/);
    deepEqual(JSON.parse(response.body), { error: response.statusCode === 404 ? "not_found" : "invalid_request" });
    ok(!response.body.includes(outsideContent));
    ok(!response.body.includes(fixture.directory));
    ok(!JSON.stringify(response.headers).includes(fixture.directory));
  }
});

test("API stays available when no UI directory is configured", async (t) => {
  const app = await setup(t).start();
  equal((await json(app, "/api/v1/desk")).seq, 0);
  for (const path of ["/", "/desk", "/console/", "/assets/app.js"]) await assertNotFound(app, path);
});

test("API stays available when the UI build or a valid index is missing", async (t) => {
  const fixture = setup(t);
  const dist = join(fixture.directory, "dist");
  const app = await fixture.start({ uiDistDir: dist });

  async function assertUnavailable() {
    equal((await json(app, "/api/v1/desk")).seq, 0);
    for (const path of ["/", "/desk/", "/console", "/assets/app.js"]) await assertNotFound(app, path);
  }

  await assertUnavailable();
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "assets", "app.js"), appJs);
  await assertUnavailable();

  const outsideIndex = join(fixture.directory, "private.html");
  writeFileSync(outsideIndex, outsideContent);
  symlinkSync(outsideIndex, join(dist, "index.html"));
  await assertUnavailable();
});
