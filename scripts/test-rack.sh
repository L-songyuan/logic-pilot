#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .build/instruments
xcrun clang++ -std=c++23 -O2 -Wall -Wextra -Werror -fblocks -mmacosx-version-min=14.0 test/RackHost.cpp -framework CoreFoundation -framework AudioToolbox -framework AudioUnit -o .build/instruments/rack-host
node test/rack.integration.mjs "$@"
