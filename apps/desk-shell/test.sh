#!/bin/bash
set -euo pipefail

shell_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
test_dir="$(mktemp -d "$shell_dir/.test-XXXXXX")"
trap 'rm -rf "$test_dir"' EXIT

xcrun swiftc -swift-version 6 \
    -framework AVFoundation -framework Speech -framework CoreAudio \
    "$shell_dir/Sources/ShellLogic.swift" "$shell_dir/Sources/VoiceLogic.swift" "$shell_dir/Tests/main.swift" \
    -o "$test_dir/shell-logic-tests"
"$test_dir/shell-logic-tests"

bash "$shell_dir/build.sh"
bundle="$shell_dir/dist/AI Desk.app"
plutil -lint "$bundle/Contents/Info.plist"
codesign --verify --deep --strict "$bundle"
test -d "$bundle/Contents/Resources"
test "$(plutil -extract LSUIElement raw "$bundle/Contents/Info.plist")" = true
test -n "$(plutil -extract NSMicrophoneUsageDescription raw "$bundle/Contents/Info.plist")"
test -n "$(plutil -extract NSSpeechRecognitionUsageDescription raw "$bundle/Contents/Info.plist")"
executable="$bundle/Contents/MacOS/AI Desk"
env -u AI_DESK_URL -u AI_DESK_DISPLAY_NAME "$executable" --check-config

invalid_result=0
env -u AI_DESK_DISPLAY_NAME "$executable" --check-config --url 'http://example.com:4170/desk' \
    >/dev/null 2>&1 || invalid_result=$?
if [ "$invalid_result" -ne 2 ]; then
    printf '非回环 URL 应使配置自检退出，实际退出码为 %s。\n' "$invalid_result" >&2
    exit 1
fi
