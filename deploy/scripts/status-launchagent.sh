#!/usr/bin/env bash
# 查询 AI Desk LaunchAgent 的安装与运行状态（只输出脱敏摘要）。
#
# 不读取 plist 内容、不打印日志正文、不输出任何凭据或完整路径。
set -euo pipefail

LABELS=("com.ai-desk.server" "com.ai-desk.shell")

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"

usage() {
  cat <<'EOF'
用法: status-launchagent.sh [选项]

  --launch-agents-dir <dir>    LaunchAgents 目录，默认 ~/Library/LaunchAgents
  -h, --help                   显示帮助

输出仅为脱敏摘要：plist 是否安装、launchd 状态、PID、运行次数与最近退出码。
EOF
}

die() {
  printf '错误: %s\n' "$*" >&2
  exit 2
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

launchd_service_missing() {
  local code="$1"
  local msg="$2"
  [[ "$code" -eq 113 ]] || printf '%s' "$msg" | grep -Eqi 'Could not find service|No such process'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --launch-agents-dir)
      [[ $# -ge 2 && -n "$2" ]] || die "--launch-agents-dir 需要非空取值"
      LAUNCH_AGENTS_DIR="$2"
      shift
      ;;
    --launch-agents-dir=*)
      LAUNCH_AGENTS_DIR="${1#--launch-agents-dir=}"
      [[ -n "$LAUNCH_AGENTS_DIR" ]] || die "--launch-agents-dir 需要非空取值"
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
DOMAIN="gui/$(id -u)"

field() {
  # field <launchctl print 输出> <字段名>：取首个匹配值
  local output="$1"
  local name="$2"
  printf '%s\n' "$output" | sed -n "s/^[[:space:]]*${name} = //p" | head -n 1
}

for label in "${LABELS[@]}"; do
  plist="$LAUNCH_AGENTS_DIR/$label.plist"
  if [[ -f "$plist" ]]; then
    plist_state="已安装"
  else
    plist_state="未安装"
  fi

  print_code=0
  output="$(launchctl print "$DOMAIN/$label" 2>&1)" || print_code=$?
  if [[ "$print_code" -eq 0 ]]; then
    state="$(field "$output" "state")"
    pid="$(field "$output" "pid")"
    runs="$(field "$output" "runs")"
    last_exit="$(field "$output" "last exit code")"
    summary="已加载"
    [[ -n "$state" ]] && summary="$summary · state=${state}"
    [[ -n "$pid" ]] && summary="$summary · pid=${pid}"
    [[ -n "$runs" ]] && summary="$summary · runs=${runs}"
    [[ -n "$last_exit" ]] && summary="$summary · last_exit=${last_exit}"
  elif launchd_service_missing "$print_code" "$output"; then
    summary="未加载（launchd 中无此作业）"
  else
    summary="未知（launchctl 查询失败，退出码 ${print_code}）"
  fi

  printf '%s: plist=%s · %s\n' "$label" "$plist_state" "$summary"
done

printf '提示: 端口与健康状态请运行 deploy/scripts/self-check.sh\n'
