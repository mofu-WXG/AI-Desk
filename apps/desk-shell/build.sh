#!/bin/bash
set -euo pipefail

shell_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dist_dir="$shell_dir/dist"
output="$dist_dir/AI Desk.app"
mkdir -p "$dist_dir"
staging="$(mktemp -d "$dist_dir/.build.XXXXXX")"
trap 'rm -rf "$staging"' EXIT
bundle="$staging/AI Desk.app"

mkdir -p "$bundle/Contents/"{MacOS,Resources}
cp "$shell_dir/Info.plist" "$bundle/Contents/Info.plist"
xcrun swiftc -swift-version 6 -warnings-as-errors -O -target "$(uname -m)-apple-macosx14.0" \
    -framework AppKit -framework WebKit -framework IOKit \
    -framework AVFoundation -framework Speech -framework CoreAudio \
    -framework Vision -framework CoreMedia -framework CoreVideo \
    "$shell_dir"/Sources/*.swift -o "$bundle/Contents/MacOS/AI Desk"
identity_name="${AI_DESK_CODESIGN_IDENTITY:-AI Desk Local Code Signer}"
if [ "$identity_name" = '-' ]; then
    codesign --force --sign - "$bundle"
elif identity="$("$shell_dir/setup-signing.sh" --check --identity "$identity_name" 2>/dev/null)"; then
    identity_sha1="${identity%% *}"
    codesign --force --sign "$identity_sha1" --timestamp=none \
        --requirements "=designated => identifier \"com.mofu-wxg.ai-desk.shell\" and certificate leaf = H\"$identity_sha1\"" \
        "$bundle"
    codesign --verify --strict "$bundle"
else
    printf '%s\n' '未找到本机代码签名身份。可运行 ./apps/desk-shell/setup-signing.sh 固定签名，以保留麦克风权限。' >&2
    codesign --force --sign - "$bundle"
fi

rm -rf "$output"
mv "$bundle" "$output"
printf '%s\n' "$output"
