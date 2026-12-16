#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .build
node scripts/component.mjs validate
xcrun clang++ -std=c++23 -fblocks -Wall -Wextra -Werror -O2 -mmacosx-version-min=14.0 -framework AudioUnit -framework AudioToolbox -framework CoreFoundation test/AUHost.cpp -o .build/PilotAUHost
node test/au.integration.mjs
