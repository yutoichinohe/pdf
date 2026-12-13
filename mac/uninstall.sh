#!/bin/bash
# Macの本棚を止めて自動起動を解除する（本棚フォルダとPDFはそのまま残る）
LABEL="com.pdfshelf.server"
launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
rm -rf "$HOME/Library/Application Support/pdf-shelf"
TS="$(command -v tailscale || true)"
[ -z "$TS" ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
[ -n "$TS" ] && "$TS" serve --https=443 off >/dev/null 2>&1 || true
echo "本棚サーバーを停止しました。"
