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
xcrun swiftc -swift-version 6 -O -target "$(uname -m)-apple-macosx14.0" \
    -framework AppKit -framework WebKit -framework IOKit \
    -framework AVFoundation -framework Speech -framework CoreAudio \
    "$shell_dir"/Sources/*.swift -o "$bundle/Contents/MacOS/AI Desk"
codesign --force --sign - "$bundle"

rm -rf "$output"
mv "$bundle" "$output"
printf '%s\n' "$output"
