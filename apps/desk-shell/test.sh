#!/bin/bash
set -euo pipefail

shell_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
test_dir="$(mktemp -d "$shell_dir/.test-XXXXXX")"
trap 'rm -rf "$test_dir"' EXIT

bash -n "$shell_dir/setup-signing.sh"
bash -n "$shell_dir/build.sh"
"$shell_dir/setup-signing.sh" --help >/dev/null

mkdir "$test_dir/bin"
cat > "$test_dir/bin/security" <<'EOF'
#!/bin/bash
[ "$*" = 'find-identity -v -p codesigning' ] || exit 3
cat <<'IDENTITIES'
  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "AI Desk Local Code Signer (other)"
  2) ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ "AI Desk Local Code Signer"
  3) 0123456789ABCDEF0123456789ABCDEF01234567 "AI Desk Local Code Signer"
  4) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Custom Signer"
     4 valid identities found
IDENTITIES
EOF
chmod +x "$test_dir/bin/security"
test "$(PATH="$test_dir/bin:$PATH" AI_DESK_CODESIGN_IDENTITY= "$shell_dir/setup-signing.sh" --check)" \
    = '0123456789ABCDEF0123456789ABCDEF01234567 AI Desk Local Code Signer'
test "$(PATH="$test_dir/bin:$PATH" AI_DESK_CODESIGN_IDENTITY=unused "$shell_dir/setup-signing.sh" --check --identity 'Custom Signer')" \
    = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB Custom Signer'
missing_identity_result=0
PATH="$test_dir/bin:$PATH" "$shell_dir/setup-signing.sh" --check --identity 'AI Desk Local Code' \
    >/dev/null || missing_identity_result=$?
test "$missing_identity_result" -eq 1

xcrun swiftc -swift-version 6 -warnings-as-errors \
    -framework AVFoundation -framework Speech -framework CoreAudio \
    -framework Vision -framework CoreMedia -framework CoreVideo \
    "$shell_dir/Sources/ShellLogic.swift" "$shell_dir/Sources/VoiceLogic.swift" \
    "$shell_dir/Sources/VoiceDiagnostics.swift" \
    "$shell_dir/Sources/VisionReminders.swift" \
    "$shell_dir/Sources/VisionLogic.swift" "$shell_dir/Sources/VisionGestureLogic.swift" \
    "$shell_dir/Sources/PadWavDecoder.swift" "$shell_dir/Sources/GeminiLiveLogic.swift" \
    "$shell_dir/Tests/VisionTests.swift" "$shell_dir/Tests/VisionReminderTests.swift" \
    "$shell_dir/Tests/GeminiLiveTests.swift" "$shell_dir/Tests/main.swift" \
    -o "$test_dir/shell-logic-tests"
"$test_dir/shell-logic-tests"

AI_DESK_CODESIGN_IDENTITY=- bash "$shell_dir/build.sh"
bundle="$shell_dir/dist/AI Desk.app"
plutil -lint "$bundle/Contents/Info.plist"
codesign --verify --strict "$bundle"
test -d "$bundle/Contents/Resources"
test "$(plutil -extract LSUIElement raw "$bundle/Contents/Info.plist")" = true
test -n "$(plutil -extract NSMicrophoneUsageDescription raw "$bundle/Contents/Info.plist")"
test -n "$(plutil -extract NSSpeechRecognitionUsageDescription raw "$bundle/Contents/Info.plist")"
camera_usage="$(plutil -extract NSCameraUsageDescription raw "$bundle/Contents/Info.plist")"
case "$camera_usage" in
    *零录像*零磁盘*零云端*) ;;
    *)
        printf 'NSCameraUsageDescription 未说明零录像、零磁盘、零云端：%s\n' "$camera_usage" >&2
        exit 1
        ;;
esac
executable="$bundle/Contents/MacOS/AI Desk"
env -u AI_DESK_URL -u AI_DESK_DISPLAY_NAME "$executable" --check-config

invalid_result=0
env -u AI_DESK_DISPLAY_NAME "$executable" --check-config --url 'http://example.com:4170/desk' \
    >/dev/null 2>&1 || invalid_result=$?
if [ "$invalid_result" -ne 2 ]; then
    printf '非回环 URL 应使配置自检退出，实际退出码为 %s。\n' "$invalid_result" >&2
    exit 1
fi
