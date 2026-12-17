#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Build the Apple SDK from a fixed upstream commit. No system framework is changed.
sdkRev=bd98b31feff57a15989fcfab4cd86dc63382b1ac
base="$PWD/.build/v2"
sdk="$base/AudioUnitSDK"
mkdir -p "$base" dist
if [[ ! -e "$sdk/.git" ]]; then
  mkdir -p "$sdk"
  git -C "$sdk" init -q
fi
if ! git -C "$sdk" cat-file -e "$sdkRev^{commit}" 2>/dev/null; then
  git -C "$sdk" fetch --depth=1 https://github.com/apple/AudioUnitSDK.git "$sdkRev"
fi
if [[ "$(git -C "$sdk" rev-parse --verify HEAD 2>/dev/null || true)" != "$sdkRev" ]]; then
  git -C "$sdk" checkout --detach -q "$sdkRev"
fi
test "$(git -C "$sdk" rev-parse HEAD)" = "$sdkRev"
if [[ -n "$(git -C "$sdk" status --porcelain -- include src LICENSE.txt)" ]]; then
  echo 'SDK differs from the pinned source. Use a clean SDK checkout.' >&2; exit 1
fi
build="$base/au-$(uname -m)-$sdkRev"
mkdir -p "$build"
if [[ ! -f "$build/libAU.a" ]] || [[ "${REBUILD_SDK:-0}" == 1 ]]; then
  (
    cd "$build"
    export LP_SDK="$sdk"
    printf '%s\0' "$sdk"/src/AudioUnitSDK/*.cpp | xargs -0 -P4 -n1 /bin/bash -c 'xcrun clang++ -std=c++23 -mmacosx-version-min=14.0 -I"$LP_SDK/include" -Os -fvisibility=hidden -c "$1"' compile
    xcrun libtool -static -o libAU.a ./*.o
  )
fi
tmp="$base/au-$$"
trap 'rm -rf "$tmp"' EXIT
for unit in PilotBridge PilotMIDI PilotRack; do
  file="$unit.cpp"
  if [[ "$unit" == PilotBridge ]]; then
    name="Logic Pilot Bridge.component"
    extra=()
  elif [[ "$unit" == PilotRack ]]; then
    name="Logic Pilot Rack.component"
    file="$unit.mm"
    extra=(-fobjc-arc -framework Foundation -framework CoreMIDI)
  else
    name="Logic Pilot MIDI.component"
    extra=(-framework CoreMIDI)
  fi
  out="$tmp/$name"
  mkdir -p "$out/Contents/MacOS" "$out/Contents/Resources"
  cp "audio-unit/$unit.plist" "$out/Contents/Info.plist"
  cp LICENSE "$out/Contents/Resources/LogicPilot-LICENSE.txt"
  cp "$sdk/LICENSE.txt" "$out/Contents/Resources/AudioUnitSDK-LICENSE.txt"
  printf '%s\n' "Apple AudioUnitSDK 1.4.0 ($sdkRev), Copyright Apple Inc., Apache 2.0" "https://github.com/apple/AudioUnitSDK" >"$out/Contents/Resources/NOTICE.txt"
  plutil -lint "$out/Contents/Info.plist"
  xcrun clang++ -std=c++23 -mmacosx-version-min=14.0 -I"$sdk/include" -O2 -fvisibility=hidden -Wall -Wextra \
    "audio-unit/$file" "$build/libAU.a" -bundle -framework CoreAudio -framework CoreFoundation \
    -framework AudioToolbox -framework AudioUnit -framework CoreServices ${extra[@]+"${extra[@]}"} -o "$out/Contents/MacOS/$unit"
  if [[ "$unit" == PilotBridge ]]; then
    ui="$out/Contents/Resources/PilotEditor.bundle"
    mkdir -p "$ui/Contents/MacOS"
    cp audio-unit/PilotEditor.plist "$ui/Contents/Info.plist"
    xcrun clang++ -std=c++23 -fobjc-arc -fblocks -Wall -Wextra -Werror -mmacosx-version-min=14.0 -O2 \
      audio-unit/PilotEditor.mm audio-unit/PilotTaskView.mm -framework AppKit -framework CoreText -framework AudioToolbox -bundle -o "$ui/Contents/MacOS/PilotEditor"
    codesign --force -s - --timestamp=none "$ui"
    codesign --verify --strict "$ui"
  fi
  codesign --force -s - --timestamp=none "$out"
  codesign --verify --strict "$out"
  if [[ -e "dist/$name" ]];then mv "dist/$name" "$tmp/previous-$unit.component";fi
  mv "$out" "dist/$name"
done
