#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS:$PATH"
if [[ "${1:-}" == "--with-au" ]]; then node scripts/component.mjs uninstall; fi
node scripts/setup.mjs uninstall
echo '已移除 MCP 注册和技能，保留工程、音频和备份。'
