#!/usr/bin/env node
// W4-03 部署回归测试：launchd 模板渲染、安全转义、参数校验、卸载 dry-run 与自检脚本。
//
// 所有写操作都限制在 mkdtempSync 创建的临时目录内，绝不触碰用户真实的
// ~/Library/LaunchAgents 或正在运行的后台服务。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEPLOY_DIR = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(DEPLOY_DIR, "..");
const SCRIPTS_DIR = path.join(DEPLOY_DIR, "scripts");
const LAUNCHD_DIR = path.join(DEPLOY_DIR, "launchd");

const INSTALL = path.join(SCRIPTS_DIR, "install-launchagent.sh");
const UNINSTALL = path.join(SCRIPTS_DIR, "uninstall-launchagent.sh");
const STATUS = path.join(SCRIPTS_DIR, "status-launchagent.sh");
const SELF_CHECK = path.join(SCRIPTS_DIR, "self-check.sh");
const SERVER_TEMPLATE = path.join(LAUNCHD_DIR, "com.ai-desk.server.plist.template");
const SHELL_TEMPLATE = path.join(LAUNCHD_DIR, "com.ai-desk.shell.plist.template");

const tempDirs = [];

function tempDir(prefix) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `ai-desk-${prefix}-`)));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function run(script, args = [], extraEnv = {}) {
  return spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
}

function lint(file) {
  const result = spawnSync("plutil", ["-lint", file], { encoding: "utf8" });
  assert.equal(
    result.status,
    0,
    `plutil -lint 失败: ${file}\n${result.stdout}${result.stderr}`,
  );
}

function plistJson(file) {
  const result = spawnSync("plutil", ["-convert", "json", "-o", "-", file], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `plutil 转换失败: ${file}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

function chmod700(dir) {
  chmodSync(dir, 0o700);
}

test("install-launchagent.sh --dry-run 生成合法 server plist 且不落盘真实目录", () => {
  const outDir = tempDir("server-out");
  const dataDir = path.join(tempDir("server-data"), "data");
  const launchAgentsDir = path.join(tempDir("server-la"), "LaunchAgents");

  const result = run(INSTALL, [
    "--dry-run",
    "--out-dir",
    outDir,
    "--data-dir",
    dataDir,
    "--launch-agents-dir",
    launchAgentsDir,
    "--port",
    "4187",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /com\.ai-desk\.server\.plist/);

  const plistPath = path.join(outDir, "com.ai-desk.server.plist");
  assert.ok(existsSync(plistPath), "未生成 server plist");
  lint(plistPath);

  const plist = plistJson(plistPath);
  assert.equal(plist.Label, "com.ai-desk.server");
  assert.equal(plist.WorkingDirectory, REPO_ROOT);
  assert.equal(plist.RunAtLoad, true);
  assert.deepEqual(plist.KeepAlive, { SuccessfulExit: false });
  assert.equal(plist.ThrottleInterval, 5);
  assert.equal(plist.ProcessType, "Interactive");
  assert.ok(Array.isArray(plist.ProgramArguments));
  assert.equal(plist.ProgramArguments.length, 2);
  assert.ok(path.isAbsolute(plist.ProgramArguments[0]), "node 路径应为绝对路径");
  assert.equal(
    plist.ProgramArguments[1],
    path.join(REPO_ROOT, "apps", "server", "dist", "cli.js"),
  );
  assert.equal(plist.EnvironmentVariables.AI_DESK_PORT, "4187");
  assert.equal(
    plist.EnvironmentVariables.AI_DESK_STORE,
    path.join(dataDir, "desk.sqlite"),
  );
  assert.equal(
    plist.EnvironmentVariables.AI_DESK_UI_DIST,
    path.join(REPO_ROOT, "apps", "ui", "dist"),
  );
  assert.equal(plist.EnvironmentVariables.HOME, process.env.HOME);
  assert.equal(plist.EnvironmentVariables.PATH, process.env.PATH);
  assert.equal(
    plist.StandardOutPath,
    path.join(dataDir, "logs", "server.stdout.log"),
  );
  assert.equal(
    plist.StandardErrorPath,
    path.join(dataDir, "logs", "server.stderr.log"),
  );

  // 安全边界：不得出现任何管理令牌/Webhook 字段
  const raw = readFileSync(plistPath, "utf8");
  assert.doesNotMatch(raw, /AI_DESK_ADMIN_TOKEN/);
  assert.doesNotMatch(raw, /webhook|signing[-_]?secret/i);

  // dry-run 不得创建数据目录，也不得写入 LaunchAgents 目录
  assert.equal(existsSync(dataDir), false, "dry-run 不应创建数据目录");
  assert.equal(existsSync(launchAgentsDir), false, "dry-run 不应创建 LaunchAgents 目录");
});

test("install-launchagent.sh --dry-run --with-shell 生成含空格路径与 Aqua 会话的 shell plist", () => {
  const outDir = tempDir("shell-out");
  const dataDir = path.join(tempDir("shell-data"), "data");

  const result = run(INSTALL, [
    "--dry-run",
    "--with-shell",
    "--out-dir",
    outDir,
    "--data-dir",
    dataDir,
    "--port",
    "4199",
  ]);
  assert.equal(result.status, 0, result.stderr);

  const serverPath = path.join(outDir, "com.ai-desk.server.plist");
  const shellPath = path.join(outDir, "com.ai-desk.shell.plist");
  assert.ok(existsSync(serverPath));
  assert.ok(existsSync(shellPath));
  lint(serverPath);
  lint(shellPath);

  const shell = plistJson(shellPath);
  assert.equal(shell.Label, "com.ai-desk.shell");
  assert.equal(shell.RunAtLoad, true);
  assert.deepEqual(shell.KeepAlive, { SuccessfulExit: false });
  assert.equal(shell.ThrottleInterval, 5);
  assert.equal(shell.LimitLoadToSessionType, "Aqua");
  assert.deepEqual(shell.ProgramArguments, [
    path.join(
      REPO_ROOT,
      "apps",
      "desk-shell",
      "dist",
      "AI Desk.app",
      "Contents",
      "MacOS",
      "AI Desk",
    ),
    "--fullscreen",
  ]);
  assert.match(shell.ProgramArguments[0], /AI Desk\.app\/Contents\/MacOS\/AI Desk$/);
  assert.equal(shell.EnvironmentVariables.AI_DESK_URL, "http://127.0.0.1:4199/desk");
  assert.equal(shell.EnvironmentVariables.HOME, process.env.HOME);
  assert.equal(
    shell.StandardOutPath,
    path.join(dataDir, "logs", "shell.stdout.log"),
  );
  assert.equal(
    shell.StandardErrorPath,
    path.join(dataDir, "logs", "shell.stderr.log"),
  );
  assert.doesNotMatch(readFileSync(shellPath, "utf8"), /AI_DESK_ADMIN_TOKEN/);
});

test("XML 特殊字符（& < > \" '）路径仍生成合法 plist", () => {
  const base = tempDir("xml");
  const outDir = path.join(base, "out");
  const weird = path.join(base, `A&B <Desk> "q" 'q'`);
  mkdirSync(weird, { recursive: true });

  const result = run(INSTALL, [
    "--dry-run",
    "--with-shell",
    "--out-dir",
    outDir,
    "--data-dir",
    weird,
  ]);
  assert.equal(result.status, 0, result.stderr);

  for (const name of ["com.ai-desk.server.plist", "com.ai-desk.shell.plist"]) {
    const file = path.join(outDir, name);
    assert.ok(existsSync(file), `未生成 ${name}`);
    lint(file);
  }

  const server = plistJson(path.join(outDir, "com.ai-desk.server.plist"));
  assert.equal(
    server.EnvironmentVariables.AI_DESK_STORE,
    path.join(weird, "desk.sqlite"),
  );
  assert.equal(server.StandardOutPath, path.join(weird, "logs", "server.stdout.log"));

  const raw = readFileSync(path.join(outDir, "com.ai-desk.server.plist"), "utf8");
  assert.match(raw, /&amp;/, "& 应被转义为 &amp;");
  assert.match(raw, /&lt;/, "< 应被转义为 &lt;");
  assert.match(raw, /&gt;/, "> 应被转义为 &gt;");
  assert.match(raw, /&quot;/, '" 应被转义为 &quot;');
  assert.match(raw, /&apos;/, "' 应被转义为 &apos;");
});

for (const badPort of ["0", "99999", "abc", "", "4170x", "65536"]) {
  test(`非法端口 ${JSON.stringify(badPort)} 返回非 0 退出码且不生成 plist`, () => {
    const outDir = tempDir("bad-port");
    const result = run(INSTALL, [
      "--dry-run",
      "--out-dir",
      outDir,
      "--data-dir",
      path.join(outDir, "data"),
      "--port",
      badPort,
    ]);
    assert.notEqual(result.status, 0, "非法端口应失败");
    assert.equal(existsSync(path.join(outDir, "com.ai-desk.server.plist")), false);
  });
}

test("边界端口 1 与 65535 被接受", () => {
  for (const port of ["1", "65535"]) {
    const outDir = tempDir("ok-port");
    const result = run(INSTALL, [
      "--dry-run",
      "--out-dir",
      outDir,
      "--data-dir",
      path.join(outDir, "data"),
      "--port",
      port,
    ]);
    assert.equal(result.status, 0, `${port}: ${result.stderr}`);
    const plist = plistJson(path.join(outDir, "com.ai-desk.server.plist"));
    assert.equal(plist.EnvironmentVariables.AI_DESK_PORT, port);
  }
});

test("uninstall-launchagent.sh --dry-run 不删除 plist 与用户数据目录", () => {
  const base = tempDir("uninstall");
  const launchAgentsDir = path.join(base, "LaunchAgents");
  const dataDir = path.join(base, "data");
  mkdirSync(launchAgentsDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  chmod700(dataDir);
  writeFileSync(path.join(dataDir, "desk.sqlite"), "placeholder");
  writeFileSync(path.join(launchAgentsDir, "com.ai-desk.server.plist"), "<plist/>");
  writeFileSync(path.join(launchAgentsDir, "com.ai-desk.shell.plist"), "<plist/>");

  const result = run(UNINSTALL, [
    "--dry-run",
    "--with-shell",
    "--launch-agents-dir",
    launchAgentsDir,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout + result.stderr, /com\.ai-desk\.server/);
  assert.match(result.stdout + result.stderr, /com\.ai-desk\.shell/);

  assert.ok(
    existsSync(path.join(launchAgentsDir, "com.ai-desk.server.plist")),
    "dry-run 不应删除 server plist",
  );
  assert.ok(
    existsSync(path.join(launchAgentsDir, "com.ai-desk.shell.plist")),
    "dry-run 不应删除 shell plist",
  );
  assert.ok(existsSync(path.join(dataDir, "desk.sqlite")), "不应删除用户数据");
});

test("uninstall-launchagent.sh 默认只处理 server，--all 覆盖两个标签", () => {
  const base = tempDir("uninstall-all");
  const launchAgentsDir = path.join(base, "LaunchAgents");
  mkdirSync(launchAgentsDir, { recursive: true });

  const onlyServer = run(UNINSTALL, [
    "--dry-run",
    "--launch-agents-dir",
    launchAgentsDir,
  ]);
  assert.equal(onlyServer.status, 0, onlyServer.stderr);
  assert.match(onlyServer.stdout + onlyServer.stderr, /com\.ai-desk\.server/);
  assert.doesNotMatch(onlyServer.stdout + onlyServer.stderr, /com\.ai-desk\.shell/);

  const all = run(UNINSTALL, [
    "--dry-run",
    "--all",
    "--launch-agents-dir",
    launchAgentsDir,
  ]);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout + all.stderr, /com\.ai-desk\.shell/);
});

// 构造一个满足自检条件的临时仓库与运行目录。
function makeHealthyFixture() {
  const repo = tempDir("repo");
  const dataDir = path.join(tempDir("data"), "data");
  mkdirSync(path.join(repo, "apps", "server", "dist"), { recursive: true });
  mkdirSync(path.join(repo, "apps", "ui", "dist"), { recursive: true });
  writeFileSync(path.join(repo, "apps", "server", "dist", "cli.js"), "// stub\n");
  writeFileSync(path.join(repo, "apps", "ui", "dist", "index.html"), "<!doctype html>\n");
  mkdirSync(path.join(dataDir, "logs"), { recursive: true });
  chmod700(dataDir);
  chmod700(path.join(dataDir, "logs"));
  const sourceDb = path.join(tempDir("source"), "statev2.sqlite");
  writeFileSync(sourceDb, "placeholder");
  return { repo, dataDir, sourceDb };
}

test("self-check.sh --skip-http 在健康夹具上给出 PASS 且不泄露密钥/URL", () => {
  const { repo, dataDir, sourceDb } = makeHealthyFixture();
  const result = run(SELF_CHECK, [
    "--skip-http",
    "--repo-root",
    repo,
    "--data-dir",
    dataDir,
    "--source-db",
    sourceDb,
  ]);

  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output);
  assert.match(output, /PASS {2}数据目录存在且可写/);
  assert.match(output, /PASS {2}数据目录权限为 700/);
  assert.match(output, /PASS {2}源库可读/);
  assert.match(output, /PASS {2}服务端构建产物存在/);
  assert.match(output, /PASS {2}前端构建产物存在/);
  assert.match(output, /汇总: PASS \d+ · WARN \d+ · FAIL 0/);

  // 脱敏：不得输出 URL、令牌或凭据值
  assert.doesNotMatch(output, /https?:\/\//i);
  assert.doesNotMatch(output, /AI_DESK_ADMIN_TOKEN/);
  assert.doesNotMatch(output, /[Bb]earer /);
  assert.ok(!output.includes("fixture-webhook-value"));
});

test("self-check.sh --skip-http 对缺失源库与缺失构建产物给出 FAIL 与非 0 退出码", () => {
  const repo = tempDir("repo-broken");
  const dataDir = path.join(tempDir("data-broken"), "data");
  mkdirSync(dataDir, { recursive: true });
  chmod700(dataDir);
  const missingDb = path.join(tempDir("source-missing"), "nope.sqlite");

  const result = run(SELF_CHECK, [
    "--skip-http",
    "--repo-root",
    repo,
    "--data-dir",
    dataDir,
    "--source-db",
    missingDb,
  ]);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1, output);
  assert.match(output, /FAIL {2}源库不存在/);
  assert.match(output, /FAIL {2}缺少服务端构建产物/);
  assert.match(output, /FAIL {2}缺少前端构建产物/);
  assert.match(output, /FAIL [3-9]/);
  assert.doesNotMatch(output, /https?:\/\//i);
});

test("self-check.sh 仅在 shell bundle 存在时检查持久化签名并脱敏", () => {
  const { repo, dataDir, sourceDb } = makeHealthyFixture();
  const fakeHome = tempDir("signing-home");
  const fakeBin = tempDir("signing-bin");
  const bundle = path.join(repo, "apps", "desk-shell", "dist", "AI Desk.app");
  const invocationLog = path.join(fakeHome, "codesign-invocations");
  const codesign = path.join(fakeBin, "codesign");
  const security = path.join(fakeBin, "security");
  writeFileSync(security, "#!/bin/bash\nexit 1\n", { mode: 0o755 });
  writeFileSync(codesign, `#!/bin/bash
set -eu
[[ "$#" -eq 3 && "$3" == "$EXPECTED_BUNDLE" ]] || exit 2
printf '%s\\n' "$1" >> "$CODESIGN_INVOCATIONS"
if [[ "$1" == "--verify" && "$2" == "--strict" ]]; then
  [[ "$SIGNATURE_CASE" != "tampered" ]] || { echo "raw-signing-secret" >&2; exit 1; }
  exit 0
fi
[[ "$1" == "-dr" && "$2" == "-" ]] || exit 2
echo "Executable=/fixture/private/cdhash/AI Desk" >&2
case "$SIGNATURE_CASE" in
  adhoc) echo '# designated => cdhash H"fixture-hash"' >&2 ;;
  persistent|tampered) echo 'designated => identifier "fixture" and certificate leaf = H"fixture-hash"' >&2 ;;
  unsigned) echo "raw-signing-secret" >&2; exit 1 ;;
esac
`, { mode: 0o755 });

  const args = ["--skip-http", "--repo-root", repo, "--data-dir", dataDir, "--source-db", sourceDb];
  const env = {
    HOME: fakeHome,
    PATH: `${fakeBin}:${process.env.PATH}`,
    EXPECTED_BUNDLE: bundle,
    CODESIGN_INVOCATIONS: invocationLog,
  };
  const withoutBundle = run(SELF_CHECK, args, { ...env, SIGNATURE_CASE: "persistent" });
  assert.equal(withoutBundle.status, 0, withoutBundle.stderr);
  assert.doesNotMatch(withoutBundle.stdout, /AI Desk\.app/);
  assert.equal(existsSync(invocationLog), false);
  mkdirSync(bundle, { recursive: true });

  for (const [signature, expected, invokesVerify] of [
    ["persistent", /PASS {2}AI Desk\.app 已启用持久化代码签名（升级不重置麦克风权限）/, true],
    ["adhoc", /WARN {2}AI Desk\.app 当前为临时签名，建议运行 \.\/apps\/desk-shell\/setup-signing\.sh 固定签名/, false],
    ["unsigned", /WARN {2}无法验证 AI Desk\.app 代码签名/, false],
    ["tampered", /WARN {2}无法验证 AI Desk\.app 代码签名/, true],
  ]) {
    writeFileSync(invocationLog, "");
    const result = run(SELF_CHECK, args, { ...env, SIGNATURE_CASE: signature });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 0, output);
    assert.match(output, expected);
    assert.match(output, /FAIL 0/);
    assert.doesNotMatch(output, /fixture-hash|\/fixture\/private|raw-signing-secret/);
    assert.equal(readFileSync(invocationLog, "utf8"), invokesVerify ? "-dr\n--verify\n" : "-dr\n");
  }
});

test("self-check.sh --skip-http 对宽松权限的数据目录给出 WARN（不升级为 FAIL）", () => {
  const { repo, sourceDb } = makeHealthyFixture();
  const dataDir = path.join(tempDir("data-loose"), "data");
  mkdirSync(path.join(dataDir, "logs"), { recursive: true });
  chmodSync(dataDir, 0o755);
  chmodSync(path.join(dataDir, "logs"), 0o755);

  const result = run(SELF_CHECK, [
    "--skip-http",
    "--repo-root",
    repo,
    "--data-dir",
    dataDir,
    "--source-db",
    sourceDb,
  ]);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output);
  assert.match(output, /WARN {2}数据目录权限为 755，建议 chmod 700/);
  assert.match(output, /FAIL 0/);
});

// 用独立进程启动仅监听 127.0.0.1 的 stub 服务，避免 spawnSync 阻塞事件循环。
async function startStubServer(rawBody) {
  const source = [
    'const http = require("node:http");',
    `const body = ${JSON.stringify(rawBody)};`,
    'const server = http.createServer((req, res) => {',
    '  res.setHeader("content-type", "application/json");',
    "  res.end(body);",
    "});",
    'server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port)));',
  ].join("\n");
  const child = spawn(process.execPath, ["-e", source], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const port = await new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("stub 服务启动超时")), 5000);
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (/^\d+$/.test(out)) {
        clearTimeout(timer);
        resolve(out);
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return { port, stop: () => child.kill("SIGKILL") };
}

test("self-check.sh HTTP 模式校验健康 JSON 与回环监听", async () => {
  const { repo, dataDir, sourceDb } = makeHealthyFixture();
  const healthy = {
    schemaVersion: 1,
    status: "healthy",
    checkedAt: "2026-12-02T00:00:00.000Z",
    components: {
      overall: "healthy",
      server: { status: "healthy" },
      storage: { status: "healthy" },
      watcher: { status: "healthy" },
      notifier: { channel: "feishu", status: "unknown" },
    },
  };
  const stub = await startStubServer(JSON.stringify(healthy));
  try {
    const result = run(SELF_CHECK, [
      "--repo-root",
      repo,
      "--data-dir",
      dataDir,
      "--source-db",
      sourceDb,
      "--port",
      stub.port,
    ]);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 0, output);
    assert.match(output, /PASS {2}健康接口返回预期 JSON/);
    assert.match(output, /PASS {2}健康接口响应未发现敏感字段/);
    assert.match(output, /PASS {2}监听地址仅回环/);
  } finally {
    stub.stop();
  }
});

test("self-check.sh HTTP 模式对含凭据字段的响应判 FAIL 且不回显正文", async () => {
  const { repo, dataDir, sourceDb } = makeHealthyFixture();
  const leaky = {
    schemaVersion: 1,
    status: "healthy",
    components: {
      server: { status: "healthy" },
      storage: { status: "healthy" },
      watcher: { status: "healthy" },
      notifier: {
        channel: "feishu",
        webhook: "fixture-webhook-value",
      },
    },
  };
  const stub = await startStubServer(JSON.stringify(leaky));
  try {
    const result = run(SELF_CHECK, [
      "--repo-root",
      repo,
      "--data-dir",
      dataDir,
      "--source-db",
      sourceDb,
      "--port",
      stub.port,
    ]);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 1, output);
    assert.match(output, /FAIL {2}健康接口响应疑似包含敏感字段/);
    assert.doesNotMatch(output, /fixture-webhook-value/);
  } finally {
    stub.stop();
  }
});

test("self-check.sh HTTP 模式对非 JSON 响应判 FAIL", async () => {
  const { repo, dataDir, sourceDb } = makeHealthyFixture();
  const stub = await startStubServer("<html><body>not json</body></html>");
  try {
    const result = run(SELF_CHECK, [
      "--repo-root",
      repo,
      "--data-dir",
      dataDir,
      "--source-db",
      sourceDb,
      "--port",
      stub.port,
    ]);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 1, output);
    assert.match(output, /FAIL {2}健康接口返回非预期 JSON/);
  } finally {
    stub.stop();
  }
});

test("self-check.sh 对非法端口返回参数错误退出码", () => {
  const result = run(SELF_CHECK, ["--skip-http", "--port", "0"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /非法端口/);
});

test("模板与脚本静态检查：无管理令牌明文、find-generic-password 不带 -w", () => {
  for (const template of [SERVER_TEMPLATE, SHELL_TEMPLATE]) {
    const raw = readFileSync(template, "utf8");
    assert.doesNotMatch(raw, /AI_DESK_ADMIN_TOKEN/, `${template} 不得包含管理令牌`);
    assert.doesNotMatch(raw, /webhook|signing[-_]?secret/i, `${template} 不得包含推送凭据`);
    assert.match(raw, /__NODE_BIN__|__SHELL_BIN__/);
  }

  const serverTemplate = readFileSync(SERVER_TEMPLATE, "utf8");
  assert.match(serverTemplate, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(serverTemplate, /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
  assert.match(serverTemplate, /<key>ThrottleInterval<\/key>\s*<integer>5<\/integer>/);

  const shellTemplate = readFileSync(SHELL_TEMPLATE, "utf8");
  assert.match(shellTemplate, /<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/);

  const scripts = [
    "install-launchagent.sh",
    "uninstall-launchagent.sh",
    "status-launchagent.sh",
    "self-check.sh",
  ].map((name) => path.join(SCRIPTS_DIR, name));

  for (const script of scripts) {
    const raw = readFileSync(script, "utf8");
    assert.match(raw, /^#!\/usr\/bin\/env bash/m, `${script} 需使用 env bash`);
    assert.match(raw, /^set -euo pipefail$/m, `${script} 需启用严格模式`);
    assert.doesNotMatch(raw, /AI_DESK_ADMIN_TOKEN\s*[=:]/, `${script} 不得包含管理令牌赋值`);
    for (const line of raw.split("\n")) {
      if (!line.includes("find-generic-password")) continue;
      assert.doesNotMatch(line, /(^|\s)-w(\s|$)/, `find-generic-password 禁止 -w: ${line}`);
      assert.match(line, /-s com\.ai-desk\.feishu/, `必须显式指定 service: ${line}`);
      assert.match(line, />\/dev\/null/, `必须丢弃凭据输出: ${line}`);
    }
  }
});

test("测试脚本自身不在未覆盖的 HOME 路径上写入（静态护栏）", () => {
  for (const script of [INSTALL, UNINSTALL, "status-launchagent.sh"].map((p) =>
    p.startsWith("/") ? p : path.join(SCRIPTS_DIR, p),
  )) {
    const raw = readFileSync(script, "utf8");
    assert.doesNotMatch(
      raw,
      /rm\s+-rf?\s+"\$HOME/,
      `${path.basename(script)} 不得对 HOME 做递归删除`,
    );
  }
  const uninstallRaw = readFileSync(UNINSTALL, "utf8");
  assert.doesNotMatch(uninstallRaw, /rm -rf "\$DATA_DIR"/);
  assert.doesNotMatch(uninstallRaw, /rm .*desk\.sqlite/);
});

test("脚本具备可执行权限", () => {
  for (const name of [
    "install-launchagent.sh",
    "uninstall-launchagent.sh",
    "status-launchagent.sh",
    "self-check.sh",
  ]) {
    const mode = statSync(path.join(SCRIPTS_DIR, name)).mode;
    assert.ok(mode & 0o111, `${name} 应可执行`);
  }
});

test("回归 P0-1：launchctl bootout 或 print 失败时卸载报错且不删除 plist", () => {
  const base = tempDir("uninstall-fail");
  const fakeBin = path.join(base, "bin");
  const launchAgentsDir = path.join(base, "LaunchAgents");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(launchAgentsDir, { recursive: true });
  const plistPath = path.join(launchAgentsDir, "com.ai-desk.server.plist");
  writeFileSync(plistPath, "<plist/>");

  const bootoutFailStub = path.join(fakeBin, "launchctl");
  writeFileSync(
    bootoutFailStub,
    `#!/bin/sh
if [ "$1" = "print" ]; then echo "state = running"; exit 0; fi
if [ "$1" = "bootout" ]; then echo "Operation not permitted" >&2; exit 1; fi
exit 1
`,
  );
  chmodSync(bootoutFailStub, 0o755);

  const env = { PATH: `${fakeBin}:${process.env.PATH}` };
  const res1 = run(UNINSTALL, ["--launch-agents-dir", launchAgentsDir], env);
  assert.notEqual(res1.status, 0, "bootout 失败必须返回非零");
  assert.ok(existsSync(plistPath), "bootout 失败不得删除 plist");

  writeFileSync(
    bootoutFailStub,
    `#!/bin/sh
echo "launchd transport error" >&2
exit 5
`,
  );
  const res2 = run(UNINSTALL, ["--launch-agents-dir", launchAgentsDir], env);
  assert.notEqual(res2.status, 0, "print 异常失败必须返回非零");
  assert.ok(existsSync(plistPath), "print 异常失败不得删除 plist");

  // print 成功但 bootout 返回 113 时，安装与卸载（含 --all）都必须立即中止且不触碰后续 shell
  const shellPlistPath = path.join(launchAgentsDir, "com.ai-desk.shell.plist");
  const launchctlLog = path.join(base, "launchctl.log");
  writeFileSync(shellPlistPath, "<plist-shell/>");
  writeFileSync(
    bootoutFailStub,
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(launchctlLog)}
case "$2" in
  *com.ai-desk.shell)
    exit 0
    ;;
esac
if [ "$1" = "print" ]; then echo "state = running"; exit 0; fi
if [ "$1" = "bootout" ]; then echo "Could not find service" >&2; exit 113; fi
exit 1
`,
  );
  const res3 = run(UNINSTALL, ["--all", "--launch-agents-dir", launchAgentsDir], env);
  assert.notEqual(res3.status, 0, "print 成功后 bootout 返回 113 必须返回非零");
  assert.equal(readFileSync(plistPath, "utf8"), "<plist/>", "不得删除或修改原 server plist");
  assert.equal(readFileSync(shellPlistPath, "utf8"), "<plist-shell/>", "首个失败后应立即中止，不得触碰后续 shell plist");
  assert.doesNotMatch(readFileSync(launchctlLog, "utf8"), /com\.ai-desk\.shell/, "首个失败后不得继续查询或卸载 shell");

  const { repo } = makeHealthyFixture();
  const fakeHome = tempDir("install-bootout-113");
  const res4 = run(
    INSTALL,
    ["--data-dir", path.join(fakeHome, "data"), "--launch-agents-dir", launchAgentsDir],
    { HOME: fakeHome, AI_DESK_REPO_ROOT: repo, PATH: `${fakeBin}:${process.env.PATH}` },
  );
  assert.notEqual(res4.status, 0, "安装时 print 成功后 bootout 返回 113 必须中止");
  assert.equal(readFileSync(plistPath, "utf8"), "<plist/>", "安装中止后原 plist 内容必须完整");
});

test("回归 P0-2：--dry-run --out-dir 禁止直接、通过符号链接、未创建父目录分量或换行路径指向 LaunchAgents 目录", () => {
  const fakeHome = tempDir("dryrun-home");
  const realLa = path.join(fakeHome, "Library", "LaunchAgents");
  mkdirSync(realLa, { recursive: true });
  const existing = path.join(realLa, "com.ai-desk.server.plist");
  writeFileSync(existing, "ORIGINAL_PLIST");
  const linkDir = path.join(fakeHome, "la-symlink");
  symlinkSync(realLa, linkDir);
  // 故意用字符串拼接保留字面 not-created-yet/.. 传给脚本本身，并同时覆盖 LF 与 CR
  const traversalDir = `${fakeHome}/not-created-yet/../Library/LaunchAgents`;
  const lfDir = `${fakeHome}/safe-out\nignored`;
  const crDir = `${fakeHome}/safe-out\rignored`;

  for (const outDir of [realLa, linkDir, traversalDir, lfDir, crDir]) {
    const res = run(
      INSTALL,
      ["--dry-run", "--out-dir", outDir, "--data-dir", path.join(fakeHome, "data")],
      { HOME: fakeHome },
    );
    assert.notEqual(res.status, 0, `out-dir=${JSON.stringify(outDir)} 应被拒绝`);
    assert.equal(readFileSync(existing, "utf8"), "ORIGINAL_PLIST", "不得覆盖真实 plist");
  }
});

test("回归 P1-1：数据目录含字面量 __HOME__ 与 __PROJECT__ 不被二次替换", () => {
  const base = tempDir("tpl-literal");
  const outDir = path.join(base, "out");
  const weirdData = path.join(base, "__HOME__", "__PROJECT__");
  const res = run(INSTALL, ["--dry-run", "--out-dir", outDir, "--data-dir", weirdData]);
  assert.equal(res.status, 0, res.stderr);
  const plistPath = path.join(outDir, "com.ai-desk.server.plist");
  lint(plistPath);
  const plist = plistJson(plistPath);
  assert.equal(plist.EnvironmentVariables.AI_DESK_STORE, path.join(weirdData, "desk.sqlite"));
});

test("回归 P1-2 & P1-3：缺失构建产物或空目录参数在修改作业前拒绝", () => {
  const base = tempDir("install-guard");
  const emptyRepo = path.join(base, "empty-repo");
  const fakeHome = path.join(base, "home");
  mkdirSync(emptyRepo, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

  const missingBuild = run(
    INSTALL,
    ["--data-dir", path.join(fakeHome, ".ai-desk"), "--launch-agents-dir", path.join(fakeHome, "LA")],
    { HOME: fakeHome, AI_DESK_REPO_ROOT: emptyRepo },
  );
  assert.notEqual(missingBuild.status, 0, "缺少 dist 产物应拒绝安装");
  assert.equal(existsSync(path.join(fakeHome, "LA")), false, "拒绝安装后不得写入 LaunchAgents");

  for (const args of [
    ["--dry-run", "--data-dir", ""],
    ["--dry-run", "--out-dir", ""],
    ["--dry-run", "--launch-agents-dir", ""],
  ]) {
    const res = run(INSTALL, args);
    assert.notEqual(res.status, 0, `空参数 ${args.join(" ")} 应被拒绝`);
  }

  // dry-run 与非 dry-run 均应拒绝经字面未创建父目录分量回指 HOME 的 data-dir，且保持原目录权限不变
  chmodSync(fakeHome, 0o755);
  const modeBefore = statSync(fakeHome).mode & 0o777;
  const sneakDataDir = `${fakeHome}/nonexistent/..`;
  const dryRes = run(INSTALL, ["--dry-run", "--data-dir", sneakDataDir], { HOME: fakeHome });
  assert.notEqual(dryRes.status, 0, "dry-run 必须拒绝字面 nonexistent/.. 回指 HOME 的 data-dir");
  assert.equal(statSync(fakeHome).mode & 0o777, modeBefore, "拒绝后原目录权限不得改变");
});

test("回归 P1-4 & P1-5：HTTP 自检忽略代理、拒绝非白名单属性且缺少回环监听证据时失败", async () => {
  const { repo, dataDir, sourceDb } = makeHealthyFixture();
  const extraField = {
    schemaVersion: 1,
    status: "healthy",
    checkedAt: "2026-12-02T00:00:00.000Z",
    components: {
      overall: "healthy",
      server: { status: "healthy", lastOkAt: "2026-12-02T00:00:00.000Z", sourcePath: "/private/var/secret" },
      storage: { status: "healthy", lastOkAt: "2026-12-02T00:00:00.000Z" },
      watcher: { status: "healthy", lastOkAt: "2026-12-02T00:00:00.000Z" },
      notifier: { channel: "feishu", status: "unknown", lastOkAt: null, pendingCount: 0, uncertainCount: 0 },
    },
  };
  const stub1 = await startStubServer(JSON.stringify(extraField));
  try {
    const res = run(
      SELF_CHECK,
      ["--repo-root", repo, "--data-dir", dataDir, "--source-db", sourceDb, "--port", stub1.port],
      { HTTP_PROXY: "http://127.0.0.1:1", http_proxy: "http://127.0.0.1:1" },
    );
    const out = res.stdout + res.stderr;
    assert.equal(res.status, 1, out);
    assert.match(out, /FAIL {2}健康接口响应疑似包含敏感字段或非白名单属性/);
    assert.doesNotMatch(out, /\/private\/var\/secret/);
  } finally {
    stub1.stop();
  }

  const healthy = {
    schemaVersion: 1,
    status: "healthy",
    checkedAt: "2026-12-02T00:00:00.000Z",
    components: {
      overall: "healthy",
      server: { status: "healthy", lastOkAt: "2026-12-02T00:00:00.000Z" },
      storage: { status: "healthy", lastOkAt: "2026-12-02T00:00:00.000Z" },
      watcher: { status: "healthy", lastOkAt: "2026-12-02T00:00:00.000Z" },
      notifier: { channel: "feishu", status: "unknown", lastOkAt: null, pendingCount: 0, uncertainCount: 0 },
    },
  };
  const fakeBin = path.join(tempDir("lsof-fail"), "bin");
  mkdirSync(fakeBin, { recursive: true });
  const fakeLsof = path.join(fakeBin, "lsof");
  writeFileSync(fakeLsof, "#!/bin/sh\nexit 1\n");
  chmodSync(fakeLsof, 0o755);

  const stub2 = await startStubServer(JSON.stringify(healthy));
  try {
    const res = run(
      SELF_CHECK,
      ["--repo-root", repo, "--data-dir", dataDir, "--source-db", sourceDb, "--port", stub2.port],
      { PATH: `${fakeBin}:${process.env.PATH}`, HTTP_PROXY: "http://127.0.0.1:1" },
    );
    const out = res.stdout + res.stderr;
    assert.equal(res.status, 1, out);
    assert.match(out, /FAIL {2}无法确认本机端口/);
  } finally {
    stub2.stop();
  }
});

test("回归 P2：status-launchagent.sh 区分未加载与 launchctl 查询失败", () => {
  const base = tempDir("status-err");
  const fakeBin = path.join(base, "bin");
  mkdirSync(fakeBin, { recursive: true });
  const stub = path.join(fakeBin, "launchctl");
  writeFileSync(stub, "#!/bin/sh\necho 'permission denied' >&2\nexit 5\n");
  chmodSync(stub, 0o755);
  const res = run(STATUS, ["--launch-agents-dir", base], { PATH: `${fakeBin}:${process.env.PATH}` });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /未知（launchctl 查询失败/);
});
