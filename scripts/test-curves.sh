#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .build
xcrun clang++ -std=c++23 -Wall -Wextra -Werror -mmacosx-version-min=14.0 -O1 \
  -fsanitize=address,undefined test/CurveCheck.cpp -o .build/curve-check
.build/curve-check
xcrun clang++ -std=c++23 -Wall -Wextra -Werror -mmacosx-version-min=14.0 -O1 \
  -fsanitize=address,undefined test/AuditionCheck.cpp -o .build/audition-check
.build/audition-check
bash scripts/test-au.sh --private
