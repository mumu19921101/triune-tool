#!/bin/bash
# Triune Tool 安裝（Mac）：打開「終端機」，輸入 bash 和一個空格，把這個檔案拖進視窗，按 Enter。
# 只檢查、建立空的資料庫和桌面捷徑；除了你同意的 Node.js，不安裝其他軟體、不花錢。
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
cd "$(dirname "$0")" || exit 1
# 從網路下載的檔案 Mac 會加上「隔離」標記，先拿掉，之後雙擊才不會被擋。
xattr -dr com.apple.quarantine . 2>/dev/null
chmod +x "Triune Tool.command" "安裝.command" 2>/dev/null

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "這台 Mac 還沒有 Node.js（控制台需要它，免費）。"
  if command -v brew >/dev/null 2>&1; then
    read -r -p "要用 Homebrew 自動安裝嗎？(Y/n) " a
    case "$a" in [nN]*) ;; *) brew install node ;; esac
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "請在打開的網頁下載 macOS 安裝檔（.pkg），雙擊安裝，裝好後再執行一次這個安裝。"
    open "https://nodejs.org/"
    read -r -p "按 Enter 關閉…" _
    exit 1
  fi
fi

if node hub/tools/setup.mjs; then
  read -r -p "要現在打開控制台嗎？(Y/n) " a
  case "$a" in
    [nN]*) ;;
    *) open "$HOME/Desktop/Triune Tool.command"; exit 0 ;;
  esac
fi
read -r -p "按 Enter 關閉…" _
