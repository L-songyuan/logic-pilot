#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .build
files=()
for f in native/*.swift; do
  if [ "$f" != native/Bridge.swift ]; then files+=("$f"); fi
done
exe=".build/check-surface-$$"
trap 'rm -f "$exe"' EXIT
xcrun swiftc -j 5 -swift-version 5 -parse-as-library -target "$(uname -m)-apple-macosx14.0" "${files[@]}" test/SurfaceChecks.swift -o "$exe"
"$exe"
