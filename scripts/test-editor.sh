#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .build
codesign --verify --deep --strict "dist/Logic Pilot Bridge.component"
xcrun clang++ -std=c++23 -fblocks -fobjc-arc -Wall -Wextra -Werror -O2 -mmacosx-version-min=14.0 \
 test/PanelHost.mm -framework AVFoundation -framework CoreAudioKit -framework AppKit -framework AudioToolbox -o .build/panel-test
node test/editor.integration.mjs "$@"
