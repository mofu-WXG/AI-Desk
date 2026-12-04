# AI Desk 部署（macOS launchd）

本目录承载 W4-03 的主机部署资产：LaunchAgent 模板、运维脚本与自动化回归测试。
设计对齐 [`SPEC.md`](../SPEC.md) §7（本地安全与脱敏红线）与
[`docs/ai-desk-v1.1/design.md`](../docs/ai-desk-v1.1/design.md) 二、系统架构与部署。

## 目录结构

```text
deploy/
├── launchd/
│   ├── com.ai-desk.server.plist.template   # 服务端（登录自启 + 失败保活）
│   └── com.ai-desk.shell.plist.template    # 副屏桌面壳（仅 Aqua 图形会话）
├── scripts/
│   ├── install-launchagent.sh              # 安装（支持 --dry-run）
│   ├── uninstall-launchagent.sh            # 卸载（保留用户数据）
│   ├── status-launchagent.sh               # 脱敏状态摘要
│   └── self-check.sh                       # 部署自检（PASS/WARN/FAIL）
└── test/
    └── deploy.test.mjs                     # node:test 回归测试（全临时目录）
```

## 安装与卸载

```bash
# 先预览生成的 plist（不写 ~/Library/LaunchAgents，不调用 launchctl）
deploy/scripts/install-launchagent.sh --dry-run --out-dir /tmp/ai-desk-plists
plutil -lint /tmp/ai-desk-plists/*.plist

# 正式安装（默认端口 4170，数据目录 ~/.ai-desk）
pnpm build
deploy/scripts/install-launchagent.sh

# 同时安装副屏壳（需先构建 apps/desk-shell）
deploy/scripts/install-launchagent.sh --with-shell

# 查看状态 / 自检
deploy/scripts/status-launchagent.sh
deploy/scripts/self-check.sh

# 卸载（只移除 plist 与 launchd 作业，绝不删除 desk.sqlite、日志或 Keychain 凭据）
deploy/scripts/uninstall-launchagent.sh --all
```

### 参数速查

| 脚本 | 关键参数 |
| --- | --- |
| `install-launchagent.sh` | `--dry-run`、`--with-shell`、`--port <1..65535>`、`--data-dir`、`--launch-agents-dir`、`--out-dir`、`--shell-bin`、`--allow-missing-shell` |
| `uninstall-launchagent.sh` | `--with-shell`、`--all`、`--launch-agents-dir`、`--dry-run` |
| `status-launchagent.sh` | `--launch-agents-dir` |
| `self-check.sh` | `--port`、`--data-dir`、`--source-db`、`--repo-root`、`--skip-http` |

`install-launchagent.sh` 会先 XML 转义 `& < > " '` 再填充模板，因此
`AI Desk.app` 这类含空格路径、以及含特殊字符的数据目录都能通过 `plutil -lint`。
非 dry-run 安装使用现代接口：`launchctl bootout gui/$(id -u)/<label>`（忽略未加载）
+ `launchctl bootstrap gui/$(id -u) <plist>`。

## 安全边界

- plist **只**包含运行所需的端口、数据目录、UI 产物、`HOME` 与 `PATH`；
  不写入管理令牌、Webhook URL 或签名密钥——推送凭据仅存 macOS Keychain。
- `self-check.sh` 只用 `security find-generic-password -s com.ai-desk.feishu -a <account>`
  判断条目是否存在，**不读取内容**（无 `-w`），也不打印任何凭据。
- HTTP 自检会确认 `/api/v1/health` 返回预期 JSON、响应中无敏感字段，
  并用 `lsof` 校验监听地址仅回环（`127.0.0.1` / `::1`）。
- 测试全部在 `mkdtempSync` 临时目录执行，不触碰真实 `~/Library/LaunchAgents`，
  也不启动或停止任何已运行的后台服务。

### 控制台管理员令牌

Mac 上的服务可以从钥匙串 `com.ai-desk.admin` 读取账号 `console` 的 64 位十六进制随机令牌。启动环境显式提供的 `AI_DESK_ADMIN_TOKEN` 优先。钥匙串配置与启动环境均由本机管理员管理。

已配置钥匙串的 Mac 可用以下命令将令牌复制到剪贴板，再粘贴到 `/console` 的「管理员会话令牌」输入框。

```bash
/usr/bin/security find-generic-password -s com.ai-desk.admin -a console -w | /usr/bin/pbcopy
```

## 测试

```bash
node --test deploy/test/deploy.test.mjs
bash -n deploy/scripts/*.sh
```

`node:test` 使用系统 `plutil` 做真实解析校验（含 `& < > " '` 特殊字符路径），
覆盖：server/shell 模板渲染、边界端口校验、卸载 dry-run 不删数据、
自检 PASS/WARN/FAIL 行为与脱敏静态检查。
