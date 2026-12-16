#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .build
flags=(-std=c++23 -fblocks -mmacosx-version-min=14.0 -Wall -Wextra -Werror -O2)
xcrun clang++ "${flags[@]}" -O1 -fsanitize=address,undefined test/NoteMap.cpp -o .build/check-notemap
.build/check-notemap
codesign --verify --strict "dist/Logic Pilot MIDI.component"
xcrun clang++ "${flags[@]}" test/MIDIFXHost.cpp -framework CoreFoundation -framework AudioToolbox \
  -framework AudioUnit -framework CoreMIDI -o .build/MIDIFXHost
node test/midi-fx.integration.mjs
if [[ "${1:-}" == "--registered" ]]; then
  node scripts/component.mjs validate --midi
  node test/midi-fx.integration.mjs --oop
fi
