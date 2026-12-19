#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .build
sources=()
for f in native/*.swift; do
  if [ "$f" != native/Bridge.swift ]; then sources+=("$f"); fi
done
exe=".build/logic-checks-$$"
panel=.build/pilot-view.$$.o
trap 'rm -f "$panel" "$exe"' EXIT
source scripts/compile-view.sh
xcrun swiftc "${view_flags[@]}" -j 5 -swift-version 5 -parse-as-library -target "$(uname -m)-apple-macosx14.0" "${sources[@]}" test/NativeChecks.swift test/bounce341.swift test/TranscriptionAudioChecks.swift -o "$exe"
"$exe"
