#!/bin/bash
# Macの本棚をセットアップする（最初の1回だけ。設定を変えたいときは再実行）
#   bash install.sh [本棚フォルダ] [アプリのURL]
# 例: bash install.sh ~/Books https://yourname.github.io
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

BOOKS="${1:-$HOME/Books}"
BOOKS="${BOOKS/#\~/$HOME}"
ORIGIN="$2"

# アプリの置き場所（GitHub Pages）を調べる
if [ -z "$ORIGIN" ] && command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  ORIGIN="https://$(gh api user -q .login | tr 'A-Z' 'a-z').github.io"
fi
if [ -z "$ORIGIN" ]; then
  read -r -p "アプリのURLの先頭部分（例: https://yourname.github.io）: " ORIGIN
fi
ORIGIN="${ORIGIN%/}"
ORIGIN="$(printf '%s' "$ORIGIN" | sed -E 's#^(https?://[^/]+).*#\1#')"

case "$BOOKS" in
  "$HOME/Documents"*|"$HOME/Desktop"*|"$HOME/Downloads"*|"$HOME/Library/Mobile Documents"*)
    say "注意: 書類・デスクトップ・ダウンロード・iCloud Drive の中は、macOS の保護で常駐サーバーから読めないことがあります。~/Books のような場所がおすすめです。"
    ;;
esac

mkdir -p "$BOOKS"
APP_DIR="$HOME/Library/Application Support/pdf-shelf"
mkdir -p "$APP_DIR" "$HOME/Library/Logs"
cp "$HERE/serve.py" "$APP_DIR/serve.py"

# ログイン時に自動起動する設定（LaunchAgent）
LABEL="com.pdfshelf.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/python3</string>
    <string>$APP_DIR/serve.py</string>
    <string>--dir</string><string>$BOOKS</string>
    <string>--port</string><string>8765</string>
    <string>--allow-origin</string><string>$ORIGIN</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/pdf-shelf.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/pdf-shelf.log</string>
</dict>
</plist>
EOF
launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

# 起動確認
for i in 1 2 3 4 5 6 7 8 9 10; do
  curl -fs http://127.0.0.1:8765/list >/dev/null 2>&1 && break
  sleep 0.5
done
if ! curl -fs http://127.0.0.1:8765/list >/dev/null 2>&1; then
  say "本棚サーバーが起動しませんでした。ログ: ~/Library/Logs/pdf-shelf.log"
  tail -n 20 "$HOME/Library/Logs/pdf-shelf.log" 2>/dev/null || true
  exit 1
fi

# Tailscale で自分の端末にだけ公開する
TS="$(command -v tailscale || true)"
[ -z "$TS" ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
if [ -z "$TS" ]; then
  say "tailscale コマンドが見つかりません。Tailscale アプリを起動してから再実行してください。"
  exit 1
fi
say "Tailscale で公開します（初回は HTTPS を有効にするためのリンクが表示されることがあります。開いて有効にしてください）"
"$TS" serve --bg 8765

HOSTNAME_TS="$("$TS" status --json | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')"
URL="https://$HOSTNAME_TS"

say "完了しました"
echo "  本棚フォルダ : $BOOKS   （ここに PDF を入れる。サブフォルダも可）"
echo "  Mac のアドレス: $URL"
echo "  アプリの場所  : $ORIGIN"
echo
echo "iPad のアプリのホーム画面で「Macの本棚」の「設定」を押し、上の Mac のアドレスを貼り付けてください。"
printf '%s' "$URL" | pbcopy 2>/dev/null && echo "（Mac のアドレスはクリップボードにコピーしました。ユニバーサルクリップボードで iPad に貼り付けられます）"
