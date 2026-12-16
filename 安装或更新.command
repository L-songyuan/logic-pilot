#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS:$PATH"
if [ ! -f dist/main.mjs ] || [ ! -f dist/logic-bridge ]; then
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
fi
node scripts/setup.mjs install
if [[ "${1:-}" == "--with-au" || "${1:-}" == "--studio" ]]; then
  if [[ ! -d "dist/Logic Pilot Bridge.component" ]]; then npm run build:au; fi
  node scripts/component.mjs install
  if [[ "${1:-}" == "--studio" ]]; then
    node scripts/component.mjs install --midi
    node scripts/component.mjs install --rack
  fi
fi
echo '已安装，请在新的本地 Codex 对话中使用 $logic-pro。'
