#!/bin/bash
# Triune Tool（Mac）：雙擊開啟。這個視窗請保持開著；關掉就停止控制台。
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
cd "$(dirname "$0")/hub" || exit 1
node console/server.mjs --open
