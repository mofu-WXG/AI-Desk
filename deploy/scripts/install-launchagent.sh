#!/usr/bin/env bash
# 安装 AI Desk 的 macOS LaunchAgent（登录自启 + 失败保活）。
#
# 默认对真实用户会话生效：写入 ~/Library/LaunchAgents 并 bootstrap 到 gui/${UID}。
# 使用 --dry-run 时只在临时目录或标准输出渲染 plist 并做 plutil -lint，
# 不写入 ~/Library/LaunchAgents，也不调用任何 launchctl 子命令。
set -euo pipefail

LABEL_SERVER="com.ai-desk.server"
LABEL_SHELL="com.ai-desk.shell"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="${AI_DESK_REPO_ROOT:-$(cd -- "$DEPLOY_DIR/.." && pwd)}"
TEMPLATE_DIR="$DEPLOY_DIR/launchd"

DRY_RUN=0
WITH_SHELL=0
PORT="4170"
DATA_DIR="${HOME}/.ai-desk"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
OUT_DIR=""
SHELL_BIN=""
ALLOW_MISSING_SHELL=0

usage() {
  cat <<'EOF'
用法: install-launchagent.sh [选项]

  --dry-run                    仅渲染 plist 并做 plutil -lint；不写系统目录、不调用 launchctl
  --with-shell                 同时安装 com.ai-desk.shell（副屏桌面壳）
  --port <port>                服务端口，默认 4170，取值 1..65535
  --data-dir <dir>             数据目录，默认 ~/.ai-desk
  --launch-agents-dir <dir>    LaunchAgents 目录，默认 ~/Library/LaunchAgents
  --out-dir <dir>              配合 --dry-run，将渲染结果写入该目录；省略则输出到 stdout
  --shell-bin <path>           副屏壳可执行文件，默认 <repo>/apps/desk-shell/dist/AI Desk.app/Contents/MacOS/AI Desk
  --allow-missing-shell        副屏壳不存在时仍然安装（默认拒绝，避免 KeepAlive 反复拉起失败进程）
  -h, --help                   显示帮助

安全边界：plist 中不写入任何推送凭据、Webhook URL 或管理令牌；凭据仅存 macOS Keychain。
EOF
}

die() {
  printf '错误: %s\n' "$*" >&2
  exit 2
}

info() {
  printf '%s\n' "$*" >&2
}

abs_path() {
  local p="$1"
  if [[ "$p" == "~" ]]; then
    p="$HOME"
  elif [[ "$p" == "~/"* ]]; then
    p="$HOME/${p#\~/}"
  elif [[ "$p" != /* ]]; then
    p="$PWD/$p"
  fi
  printf '%s' "$p"
}

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  s="${s//\'/&apos;}"
  printf '%s' "$s"
}

# render_template <template> KEY=value...  （值须已做 XML 转义）
render_template() {
  local template="$1"
  shift
  local content
  content="$(<"$template")"
  local pair key value
  for pair in "$@"; do
    key="${pair%%=*}"
    value="${pair#*=}"
    content="${content//__${key}__/$value}"
  done
  if printf '%s' "$content" | grep -Eq '__[A-Z][A-Z_]*__'; then
    die "模板 $template 存在未替换的占位符"
  fi
  printf '%s\n' "$content"
}

# emit_plist <dest|""> <content> <label>
# 先在临时文件上做 plutil -lint，通过后再落盘或输出，避免留下半成品。
emit_plist() {
  local dest="$1"
  local content="$2"
  local label="$3"
  local tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/ai-desk-plist.XXXXXX")"
  printf '%s\n' "$content" > "$tmp"
  if ! plutil -lint "$tmp" >/dev/null 2>&1; then
    rm -f "$tmp"
    die "生成的 $label plist 未通过 plutil -lint（请检查路径转义）"
  fi
  if [[ -n "$dest" ]]; then
    mv -f "$tmp" "$dest"
  else
    cat "$tmp"
    rm -f "$tmp"
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --with-shell) WITH_SHELL=1 ;;
    --allow-missing-shell) ALLOW_MISSING_SHELL=1 ;;
    --port)
      [[ $# -ge 2 ]] || die "--port 需要取值"
      PORT="$2"
      shift
      ;;
    --port=*)
      PORT="${1#--port=}"
      ;;
    --data-dir)
      [[ $# -ge 2 ]] || die "--data-dir 需要取值"
      DATA_DIR="$2"
      shift
      ;;
    --data-dir=*)
      DATA_DIR="${1#--data-dir=}"
      ;;
    --launch-agents-dir)
      [[ $# -ge 2 ]] || die "--launch-agents-dir 需要取值"
      LAUNCH_AGENTS_DIR="$2"
      shift
      ;;
    --launch-agents-dir=*)
      LAUNCH_AGENTS_DIR="${1#--launch-agents-dir=}"
      ;;
    --out-dir)
      [[ $# -ge 2 ]] || die "--out-dir 需要取值"
      OUT_DIR="$2"
      shift
      ;;
    --out-dir=*)
      OUT_DIR="${1#--out-dir=}"
      ;;
    --shell-bin)
      [[ $# -ge 2 ]] || die "--shell-bin 需要取值"
      SHELL_BIN="$2"
      shift
      ;;
    --shell-bin=*)
      SHELL_BIN="${1#--shell-bin=}"
      ;;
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
  die "HOME 未设置，无法确定默认数据目录"
fi

# 端口校验：纯数字、无前导长度异常、1..65535
if [[ ! "$PORT" =~ ^[0-9]+$ ]]; then
  die "非法端口 '$PORT'：必须是 1..65535 的整数"
fi
if (( ${#PORT} > 5 )); then
  die "非法端口 '$PORT'：必须是 1..65535 的整数"
fi
PORT_NUM=$((10#$PORT))
if (( PORT_NUM < 1 || PORT_NUM > 65535 )); then
  die "非法端口 '$PORT'：必须是 1..65535 的整数"
fi
PORT="$PORT_NUM"

DATA_DIR="$(abs_path "$DATA_DIR")"
LAUNCH_AGENTS_DIR="$(abs_path "$LAUNCH_AGENTS_DIR")"
[[ -n "$OUT_DIR" ]] && OUT_DIR="$(abs_path "$OUT_DIR")"
if [[ -z "$SHELL_BIN" ]]; then
  SHELL_BIN="$REPO_ROOT/apps/desk-shell/dist/AI Desk.app/Contents/MacOS/AI Desk"
fi
SHELL_BIN="$(abs_path "$SHELL_BIN")"
[[ "$DATA_DIR" != "/" ]] || die "数据目录不能是根目录"

if [[ "$DRY_RUN" -eq 1 && -n "$OUT_DIR" ]]; then
  mkdir -p "$OUT_DIR"
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    NODE_BIN="node"
    info "警告: 未找到 node，dry-run 使用占位路径 'node'（仅用于 plutil 校验）"
  else
    die "未找到 node 可执行文件，请先安装 Node.js（>=22）"
  fi
else
  NODE_BIN="$(abs_path "$NODE_BIN")"
fi

if ! command -v plutil >/dev/null 2>&1; then
  die "未找到 plutil（仅支持 macOS）"
fi

ES_NODE="$(xml_escape "$NODE_BIN")"
ES_REPO="$(xml_escape "$REPO_ROOT")"
ES_PORT="$(xml_escape "$PORT")"
ES_DATA="$(xml_escape "$DATA_DIR")"
ES_HOME="$(xml_escape "$HOME")"
ES_PATH="$(xml_escape "${PATH:-/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}")"
ES_SHELL="$(xml_escape "$SHELL_BIN")"

SERVER_CONTENT="$(render_template "$TEMPLATE_DIR/$LABEL_SERVER.plist.template" \
  "NODE_BIN=$ES_NODE" \
  "REPO_ROOT=$ES_REPO" \
  "PORT=$ES_PORT" \
  "DATA_DIR=$ES_DATA" \
  "HOME=$ES_HOME" \
  "PATH=$ES_PATH")"

if [[ "$WITH_SHELL" -eq 1 ]]; then
  SHELL_CONTENT="$(render_template "$TEMPLATE_DIR/$LABEL_SHELL.plist.template" \
    "SHELL_BIN=$ES_SHELL" \
    "PORT=$ES_PORT" \
    "DATA_DIR=$ES_DATA" \
    "HOME=$ES_HOME")"
fi

install_agent() {
  local label="$1"
  local content="$2"
  local dest="$LAUNCH_AGENTS_DIR/$label.plist"
  local domain="gui/$(id -u)"

  emit_plist "$dest" "$content" "$label"
  info "已写入 $dest"
  launchctl bootout "$domain/$label" >/dev/null 2>&1 || true
  if ! launchctl bootstrap "$domain" "$dest"; then
    die "launchctl bootstrap $label 失败（请检查 plist 与程序路径）"
  fi
  info "已加载 ${label}（${domain}）"
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  if [[ -n "$OUT_DIR" ]]; then
    emit_plist "$OUT_DIR/$LABEL_SERVER.plist" "$SERVER_CONTENT" "$LABEL_SERVER"
    printf '%s\n' "$OUT_DIR/$LABEL_SERVER.plist"
    if [[ "$WITH_SHELL" -eq 1 ]]; then
      emit_plist "$OUT_DIR/$LABEL_SHELL.plist" "$SHELL_CONTENT" "$LABEL_SHELL"
      printf '%s\n' "$OUT_DIR/$LABEL_SHELL.plist"
    fi
  else
    emit_plist "" "$SERVER_CONTENT" "$LABEL_SERVER"
    if [[ "$WITH_SHELL" -eq 1 ]]; then
      emit_plist "" "$SHELL_CONTENT" "$LABEL_SHELL"
    fi
  fi
  info "dry-run 完成：未写入 ${LAUNCH_AGENTS_DIR}，也未调用 launchctl"
  exit 0
fi

if [[ ! -f "$REPO_ROOT/apps/server/dist/cli.js" ]]; then
  info "警告: 未找到 $REPO_ROOT/apps/server/dist/cli.js，请先运行 pnpm build"
fi

if [[ "$WITH_SHELL" -eq 1 && ! -x "$SHELL_BIN" ]]; then
  if [[ "$ALLOW_MISSING_SHELL" -eq 1 ]]; then
    info "警告: 副屏壳不可执行（${SHELL_BIN}），按 --allow-missing-shell 继续安装"
  else
    die "副屏壳不可执行: ${SHELL_BIN}（先构建 apps/desk-shell，或加 --allow-missing-shell）"
  fi
fi

umask 077
mkdir -p "$DATA_DIR/logs" "$LAUNCH_AGENTS_DIR"
chmod 700 "$DATA_DIR" "$DATA_DIR/logs"

install_agent "$LABEL_SERVER" "$SERVER_CONTENT"
if [[ "$WITH_SHELL" -eq 1 ]]; then
  install_agent "$LABEL_SHELL" "$SHELL_CONTENT"
fi

info "安装完成：服务地址 http://127.0.0.1:$PORT/desk"
info "数据目录: ${DATA_DIR}（日志在 logs/）"
info "查看状态: deploy/scripts/status-launchagent.sh"
