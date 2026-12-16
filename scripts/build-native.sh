#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .build dist
flags=(-j 5 -swift-version 5 -target "$(uname -m)-apple-macosx14.0" -parse-as-library)
if [[ "${DEBUG:-0}" == 1 ]]; then flags+=(-Onone); else flags+=(-O -whole-module-optimization); fi
out=.build/logic-bridge.$$
panel=.build/pilot-view.$$.o
trap 'rm -f "$panel" "$out"' EXIT
source scripts/compile-view.sh
xcrun swiftc "${view_flags[@]}" "${flags[@]}" native/*.swift -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker native/AudioCapture.plist -o "$out"
codesign -s - --force --identifier local.logicpilot.bridge "$out" 2>/dev/null
mv "$out" dist/logic-bridge
