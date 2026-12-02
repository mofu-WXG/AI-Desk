#!/usr/bin/env bash
# 卸载 AI Desk 的 macOS LaunchAgent。
#
# 只删除 LaunchAgents 目录下的 plist 并 bootout；
# 绝不删除用户数据（~/.ai-desk/desk.sqlite）、日志或 Keychain 凭据。
set -euo pipefail

LABEL_SERVER="com.ai-desk.server"
LABEL_SHELL="com.ai-desk.shell"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"

WITH_SHELL=0
ALL=0
DRY_RUN=0
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"

usage() {
  cat <<'EOF'
用法: uninstall-launchagent.sh [选项]

  --with-shell                 同时卸载 com.ai-desk.shell
  --all                        卸载 com.ai-desk.server 与 com.ai-desk.shell
  --launch-agents-dir <dir>    LaunchAgents 目录，默认 ~/Library/LaunchAgents
  --dry-run                    只打印将要执行的动作，不 bootout、不删除文件
  -h, --help                   显示帮助

说明：用户数据（SQLite 数据库、日志）与 Keychain 凭据一律保留。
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

while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-shell) WITH_SHELL=1 ;;
    --all) ALL=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --launch-agents-dir)
      [[ $# -ge 2 ]] || die "--launch-agents-dir 需要取值"
      LAUNCH_AGENTS_DIR="$2"
      shift
      ;;
    --launch-agents-dir=*)
      LAUNCH_AGENTS_DIR="${1#--launch-agents-dir=}"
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
  die "HOME 未设置，无法确定默认 LaunchAgents 目录"
fi

LAUNCH_AGENTS_DIR="$(abs_path "$LAUNCH_AGENTS_DIR")"
[[ "$LAUNCH_AGENTS_DIR" != "/" ]] || die "LaunchAgents 目录不能是根目录"

LABELS=("$LABEL_SERVER")
if [[ "$WITH_SHELL" -eq 1 || "$ALL" -eq 1 ]]; then
  LABELS+=("$LABEL_SHELL")
fi

DOMAIN="gui/$(id -u)"

uninstall_agent() {
  local label="$1"
  local plist="$LAUNCH_AGENTS_DIR/$label.plist"

  if launchctl print "$DOMAIN/$label" >/dev/null 2>&1; then
    if [[ "$DRY_RUN" -eq 1 ]]; then
      info "将执行: launchctl bootout $DOMAIN/$label"
    else
      launchctl bootout "$DOMAIN/$label" >/dev/null 2>&1 || true
      info "已 bootout $label"
    fi
  else
    info "未加载: ${label}（无需 bootout）"
  fi

  if [[ -f "$plist" ]]; then
    if [[ "$DRY_RUN" -eq 1 ]]; then
      info "将删除: $plist"
    else
      rm -f "$plist"
      info "已删除: $plist"
    fi
  else
    info "未找到 plist: $plist"
  fi
}

for label in "${LABELS[@]}"; do
  uninstall_agent "$label"
done

info "用户数据与 Keychain 凭据均未改动（数据库、日志、推送密钥保持原样）"
if [[ "$DRY_RUN" -eq 1 ]]; then
  info "dry-run 完成：未修改 ${LAUNCH_AGENTS_DIR}，也未调用 launchctl bootout"
fi
