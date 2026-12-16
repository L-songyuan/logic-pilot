# Shared by the release bridge and both Swift test runners. Caller arranges
# cleanup of the per-process object and passes the link flags to swiftc.
xcrun clang++ -std=c++23 -fobjc-arc -fblocks -Wall -Wextra -Werror -O2 \
  -mmacosx-version-min=14.0 -c audio-unit/PilotTaskView.mm -o "$panel"
view_flags=(-import-objc-header audio-unit/PilotTaskView.h "$panel" -lc++ -framework CoreText)
