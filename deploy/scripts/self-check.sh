#!/usr/bin/env bash
# AI Desk 部署自检：数据目录、源库、构建产物、Keychain 配置与本地健康接口。
#
# 输出 PASS / WARN / FAIL 分项清单；存在 FAIL 时退出码为 1。
# 本脚本只做只读检查：不读取凭据内容、不打印 Webhook URL 或令牌、不修改任何配置。
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="${AI_DESK_REPO_ROOT:-$(cd -- "$DEPLOY_DIR/.." && pwd)}"

PORT="4170"
DATA_DIR="${HOME}/.ai-desk"
SOURCE_DB="${HOME}/.t3/userdata/statev2.sqlite"
SKIP_HTTP=0

PASS=0
WARN=0
FAIL=0

usage() {
  cat <<'EOF'
用法: self-check.sh [选项]

  --port <port>        服务端口，默认 4170
  --data-dir <dir>     数据目录，默认 ~/.ai-desk
  --source-db <path>   采集源库，默认 ~/.t3/userdata/statev2.sqlite
  --repo-root <dir>    仓库根目录，默认由脚本位置推导
  --skip-http          跳过 HTTP 健康接口检查（离线或单元测试用）
  -h, --help           显示帮助

退出码：0 = 无 FAIL（可含 WARN）；1 = 至少一项 FAIL；2 = 参数或环境错误。
EOF
}

die() {
  printf '错误: %s\n' "$*" >&2
  exit 2
}

pass() {
  PASS=$((PASS + 1))
  printf 'PASS  %s\n' "$*"
}

warn() {
  WARN=$((WARN + 1))
  printf 'WARN  %s\n' "$*"
}

fail() {
  FAIL=$((FAIL + 1))
  printf 'FAIL  %s\n' "$*"
}

abs_path() {
  local p="$1"
  [[ -n "$p" ]] || die "路径参数不能为空"
  if [[ "$p" == "~" ]]; then
    p="$HOME"
  elif [[ "$p" == "~/"* ]]; then
    p="$HOME/${p#\~/}"
  elif [[ "$p" != /* ]]; then
    p="$PWD/$p"
  fi
  printf '%s' "$p"
}

dir_mode() {
  stat -f '%Lp' "$1" 2>/dev/null || stat -c '%a' "$1" 2>/dev/null || true
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      [[ $# -ge 2 ]] || die "--port 需要取值"
      PORT="$2"
      shift
      ;;
    --port=*)
      PORT="${1#--port=}"
      ;;
    --data-dir)
      [[ $# -ge 2 && -n "$2" ]] || die "--data-dir 需要非空取值"
      DATA_DIR="$2"
      shift
      ;;
    --data-dir=*)
      DATA_DIR="${1#--data-dir=}"
      [[ -n "$DATA_DIR" ]] || die "--data-dir 需要非空取值"
      ;;
    --source-db)
      [[ $# -ge 2 && -n "$2" ]] || die "--source-db 需要非空取值"
      SOURCE_DB="$2"
      shift
      ;;
    --source-db=*)
      SOURCE_DB="${1#--source-db=}"
      [[ -n "$SOURCE_DB" ]] || die "--source-db 需要非空取值"
      ;;
    --repo-root)
      [[ $# -ge 2 && -n "$2" ]] || die "--repo-root 需要非空取值"
      REPO_ROOT="$2"
      shift
      ;;
    --repo-root=*)
      REPO_ROOT="${1#--repo-root=}"
      [[ -n "$REPO_ROOT" ]] || die "--repo-root 需要非空取值"
      ;;
    --skip-http) SKIP_HTTP=1 ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "未知参数: $1"
      ;;
  esac
  shift
done

if [[ -z "${HOME:-}" ]]; then
  die "HOME 未设置"
fi

if [[ ! "$PORT" =~ ^[0-9]+$ ]] || (( ${#PORT} > 5 )); then
  die "非法端口 '$PORT'：必须是 1..65535 的整数"
fi
PORT_NUM=$((10#$PORT))
if (( PORT_NUM < 1 || PORT_NUM > 65535 )); then
  die "非法端口 '$PORT'：必须是 1..65535 的整数"
fi
PORT="$PORT_NUM"

DATA_DIR="$(abs_path "$DATA_DIR")"
SOURCE_DB="$(abs_path "$SOURCE_DB")"
REPO_ROOT="$(abs_path "$REPO_ROOT")"

printf 'AI Desk 部署自检\n'
printf '数据目录: %s\n' "$DATA_DIR"
printf '源库: %s\n' "$SOURCE_DB"
[[ "$SKIP_HTTP" -eq 1 ]] && printf 'HTTP 检查: 已跳过\n'
printf '\n'

# 1. 数据目录与权限
if [[ -d "$DATA_DIR" ]]; then
  if [[ -w "$DATA_DIR" ]]; then
    pass "数据目录存在且可写"
  else
    fail "数据目录不可写（检查目录所有者与权限）"
  fi
  mode="$(dir_mode "$DATA_DIR")"
  if [[ "$mode" == "700" ]]; then
    pass "数据目录权限为 700"
  else
    warn "数据目录权限为 ${mode:-未知}，建议 chmod 700"
  fi
  if [[ -d "$DATA_DIR/logs" ]]; then
    pass "日志目录存在（$DATA_DIR/logs）"
  else
    warn "日志目录不存在，launchd 标准输出可能无法写入（运行 install-launchagent.sh 可创建）"
  fi
else
  warn "数据目录不存在（运行 deploy/scripts/install-launchagent.sh 创建）"
fi

# 2. 采集源库可读性（只读判断，不读取内容）
if [[ ! -e "$SOURCE_DB" ]]; then
  fail "源库不存在：${SOURCE_DB}（watcher 将保持未知状态）"
elif [[ ! -f "$SOURCE_DB" ]]; then
  fail "源库路径不是普通文件：$SOURCE_DB"
elif [[ -r "$SOURCE_DB" ]]; then
  pass "源库可读（仅只读检查）"
else
  fail "源库不可读：${SOURCE_DB}（检查文件权限或磁盘访问授权）"
fi

# 3. 构建产物
if [[ -f "$REPO_ROOT/apps/server/dist/cli.js" ]]; then
  pass "服务端构建产物存在（apps/server/dist/cli.js）"
else
  fail "缺少服务端构建产物 apps/server/dist/cli.js（运行 pnpm build）"
fi
if [[ -f "$REPO_ROOT/apps/ui/dist/index.html" ]]; then
  pass "前端构建产物存在（apps/ui/dist/index.html）"
else
  fail "缺少前端构建产物 apps/ui/dist/index.html（运行 pnpm build）"
fi
app_bundle="$REPO_ROOT/apps/desk-shell/dist/AI Desk.app"
if [[ -d "$app_bundle" ]]; then
  requirement=""
  if signing_output="$(codesign -dr - "$app_bundle" 2>&1)"; then
    requirement="$(printf '%s\n' "$signing_output" | sed -n 's/^\(# \)\{0,1\}designated => //p')"
  fi
  if codesign --verify --strict "$app_bundle" >/dev/null 2>&1; then
    if [[ "$requirement" == *cdhash* ]]; then
      warn "AI Desk.app 当前为临时签名，建议运行 ./apps/desk-shell/setup-signing.sh 固定签名"
    elif [[ -n "$requirement" ]]; then
      pass "AI Desk.app 已启用持久化代码签名（升级不重置麦克风权限）"
    else
      warn "无法验证 AI Desk.app 代码签名，建议重新构建后再次自检"
    fi
  else
    warn "无法验证 AI Desk.app 代码签名，建议重新构建后再次自检"
  fi
fi

# 4. Keychain 配置状态（只查是否存在，绝不读取或打印凭据内容）
if ! command -v security >/dev/null 2>&1; then
  warn "未找到 security 命令，跳过 Keychain 检查（非 macOS 环境）"
else
  for account in webhook-url signing-secret; do
    if security find-generic-password -s com.ai-desk.feishu -a "$account" >/dev/null 2>&1; then
      pass "Keychain 项 com.ai-desk.feishu/$account 已配置（内容不读取）"
    else
      warn "Keychain 项 com.ai-desk.feishu/$account 未配置（手机推送不可用）"
    fi
  done
  if security find-generic-password -s com.ai-desk.gemini-live -a api-key >/dev/null 2>&1; then
    pass "Keychain 项 com.ai-desk.gemini-live/api-key 已配置（内容不读取）"
  else
    warn "Keychain 项 com.ai-desk.gemini-live/api-key 未配置（Gemini Live 实时多模态未启用）"
  fi
fi

# 5. 本地健康接口与监听地址
if [[ "$SKIP_HTTP" -eq 0 ]]; then
  if ! command -v curl >/dev/null 2>&1; then
    fail "未找到 curl，无法检查健康接口"
  else
    base="http://127.0.0.1:$PORT"
    curl_code=0
    body="$(curl -fsS --noproxy '*' --max-time 3 "$base/api/v1/health" 2>/dev/null)" || curl_code=$?
    if [[ "$curl_code" -ne 0 || -z "$body" ]]; then
      fail "健康接口无响应：$base/api/v1/health（退出码 ${curl_code}，服务未启动或端口不符）"
    else
      validate_code=0
      printf '%s' "$body" | node -e '
        let s = "";
        const statuses = new Set(["healthy", "stale", "offline", "degraded", "unknown"]);
        const safeReason = /^[a-z0-9_.-]{1,64}$/;
        const isoLike = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
        const checkKeys = (obj, allowed) => {
          if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
          return Object.keys(obj).every((k) => allowed.has(k));
        };
        const checkComponent = (comp, extraKeys = []) => {
          const allowed = new Set(["status", "lastOkAt", "reason", ...extraKeys]);
          if (!checkKeys(comp, allowed)) return 2;
          if (typeof comp.status !== "string" || !statuses.has(comp.status)) return 1;
          if ("lastOkAt" in comp && comp.lastOkAt !== null && (typeof comp.lastOkAt !== "string" || !isoLike.test(comp.lastOkAt))) return 2;
          if ("reason" in comp && comp.reason !== undefined && (typeof comp.reason !== "string" || !safeReason.test(comp.reason))) return 2;
          return 0;
        };
        process.stdin.on("data", (d) => (s += d)).on("end", () => {
          let j;
          try { j = JSON.parse(s); } catch { process.exit(1); }
          if (!checkKeys(j, new Set(["schemaVersion", "status", "checkedAt", "components"]))) process.exit(2);
          if (j.schemaVersion !== 1 || typeof j.status !== "string" || !statuses.has(j.status)) process.exit(1);
          if ("checkedAt" in j && (typeof j.checkedAt !== "string" || !isoLike.test(j.checkedAt))) process.exit(2);
          const c = j.components;
          if (!checkKeys(c, new Set(["overall", "server", "storage", "watcher", "notifier", "home", "sourceApp", "voice", "vision", "live"]))) process.exit(2);
          if ("overall" in c && (typeof c.overall !== "string" || !statuses.has(c.overall))) process.exit(1);
          for (const k of ["server", "storage", "watcher"]) {
            const rc = checkComponent(c[k]);
            if (rc !== 0) process.exit(rc);
          }
          if ("home" in c) {
            const rc = checkComponent(c.home);
            if (rc !== 0) process.exit(rc);
          }
          if ("sourceApp" in c) {
            const rc = checkComponent(c.sourceApp);
            if (rc !== 0) process.exit(rc);
          }
          if ("voice" in c) {
            const rc = checkComponent(c.voice);
            if (rc !== 0) process.exit(rc);
          }
          if ("vision" in c) {
            const rc = checkComponent(c.vision);
            if (rc !== 0) process.exit(rc);
          }
          if ("live" in c) {
            const rc = checkComponent(c.live);
            if (rc !== 0) process.exit(rc);
          }
          if ("notifier" in c) {
            const rc = checkComponent(c.notifier, ["channel", "pendingCount", "uncertainCount"]);
            if (rc !== 0) process.exit(rc);
            if (c.notifier.channel !== "feishu") process.exit(1);
            for (const numKey of ["pendingCount", "uncertainCount"]) {
              if (numKey in c.notifier && (!Number.isSafeInteger(c.notifier[numKey]) || c.notifier[numKey] < 0)) process.exit(1);
            }
          }
          process.exit(0);
        });
      ' 2>/dev/null || validate_code=$?

      if [[ "$validate_code" -eq 0 ]]; then
        pass "健康接口返回预期 JSON（schema、枚举与脱敏字段白名单通过）"
        if printf '%s' "$body" | grep -Eqi 'webhook|signing|secret|token|bearer |AIzaSy|api[-_]?key|"/Users/|/Users/[^"]*'; then
          fail "健康接口响应疑似包含敏感字段（脱敏红线）"
        else
          pass "健康接口响应未发现敏感字段"
        fi
      elif [[ "$validate_code" -eq 2 ]]; then
        fail "健康接口响应疑似包含敏感字段或非白名单属性（脱敏红线）"
      else
        fail "健康接口返回非预期 JSON"
      fi
    fi

    if ! command -v lsof >/dev/null 2>&1; then
      fail "未找到 lsof，无法验证监听地址仅限回环"
    else
      lsof_code=0
      lsof_out="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null)" || lsof_code=$?
      listen_addrs="$(printf '%s\n' "$lsof_out" | awk 'NR > 1 { print $9 }')"
      if [[ "$lsof_code" -ne 0 || -z "$listen_addrs" ]]; then
        fail "无法确认本机端口 ${PORT} 存在回环监听套接字（lsof 退出码 ${lsof_code}）"
      else
        non_loopback="$(printf '%s\n' "$listen_addrs" | grep -Ev '^(127\.0\.0\.1|\[::1\]):[0-9]+$' || true)"
        if [[ -z "$non_loopback" ]]; then
          pass "监听地址仅回环（127.0.0.1 / ::1）"
        else
          fail "监听地址包含非回环入口（应仅监听 127.0.0.1）"
        fi
      fi
    fi
  fi
fi

printf '\n汇总: PASS %d · WARN %d · FAIL %d\n' "$PASS" "$WARN" "$FAIL"
if (( FAIL > 0 )); then
  printf '结论: 存在阻塞项，请先处理 FAIL 条目\n'
  exit 1
fi
printf '结论: 未发现阻塞项\n'
exit 0
