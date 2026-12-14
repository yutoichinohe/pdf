#!/bin/bash
# Macの本棚をセットアップする（最初の1回だけ。設定を変えたいときや、職場のIPアドレスが変わったときは再実行）
#
# 自宅など（Tailscale経由で使う）:
#   bash install.sh [本棚フォルダ] [アプリのURL]
# 職場など（同じネットワークから直接使う。Tailscale不要）:
#   bash install.sh --lan [本棚フォルダ] [アプリのURL]
#
# 例: bash install.sh ~/Books
#     bash install.sh --lan ~/Books
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

MODE=tailscale
if [ "$1" = "--lan" ]; then MODE=lan; shift; fi

BOOKS="${1:-$HOME/Books}"
BOOKS="${BOOKS/#\~/$HOME}"
ORIGIN="$2"
PORT=8765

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

EXTRA_ARGS=()
if [ "$MODE" = lan ]; then
  # ---------- 職場など：自前の証明書でHTTPS、合言葉付き ----------
  TLS="$APP_DIR/tls"
  mkdir -p "$TLS"
  chmod 700 "$TLS"
  HOST_LOCAL="$(scutil --get LocalHostName 2>/dev/null || hostname -s).local"
  IPS="$(ifconfig | awk '/inet /{print $2}' | grep -v '^127\.' || true)"

  # 端末に入れる「認証局」の証明書（初回だけ作る。作り直すと端末に入れ直しが必要）
  if [ ! -f "$TLS/ca.pem" ]; then
    say "この Mac 専用の証明書を作ります"
    cat > "$TLS/ca.cnf" <<EOF
[req]
distinguished_name = dn
[dn]
[v3_ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
EOF
    openssl genrsa -out "$TLS/ca.key" 2048 2>/dev/null
    openssl req -x509 -new -key "$TLS/ca.key" -sha256 -days 3650 \
      -subj "/CN=PDF Shelf CA ($(scutil --get ComputerName 2>/dev/null || hostname -s))" \
      -config "$TLS/ca.cnf" -extensions v3_ca -out "$TLS/ca.pem"
    chmod 600 "$TLS/ca.key"
  fi

  # サーバーの証明書（毎回作り直す：今のIPアドレスを含めるため）
  SAN="DNS:$HOST_LOCAL,DNS:localhost,IP:127.0.0.1"
  for ip in $IPS; do SAN="$SAN,IP:$ip"; done
  cat > "$TLS/leaf.cnf" <<EOF
[v3_leaf]
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = $SAN
EOF
  openssl genrsa -out "$TLS/server.key" 2048 2>/dev/null
  openssl req -new -key "$TLS/server.key" -subj "/CN=$HOST_LOCAL" -out "$TLS/server.csr"
  openssl x509 -req -in "$TLS/server.csr" -CA "$TLS/ca.pem" -CAkey "$TLS/ca.key" -CAcreateserial \
    -days 800 -sha256 -extfile "$TLS/leaf.cnf" -extensions v3_leaf -out "$TLS/server.pem" 2>/dev/null
  chmod 600 "$TLS/server.key"

  # 合言葉（初回だけ作る）
  [ -f "$TLS/token" ] || openssl rand -hex 16 > "$TLS/token"
  TOKEN="$(cat "$TLS/token")"

  EXTRA_ARGS=(--host 0.0.0.0 --tls-cert "$TLS/server.pem" --tls-key "$TLS/server.key" --token "$TOKEN")
fi

# ログイン時に自動起動する設定（LaunchAgent）
LABEL="com.pdfshelf.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$HOME/Library/LaunchAgents"
{
  cat <<EOF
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
    <string>--port</string><string>$PORT</string>
    <string>--allow-origin</string><string>$ORIGIN</string>
EOF
  for arg in "${EXTRA_ARGS[@]}"; do printf '    <string>%s</string>\n' "$arg"; done
  cat <<EOF
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/pdf-shelf.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/pdf-shelf.log</string>
</dict>
</plist>
EOF
} > "$PLIST"
chmod 600 "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

# 起動確認
if [ "$MODE" = lan ]; then
  CHECK=(curl -fs --cacert "$TLS/ca.pem" "https://127.0.0.1:$PORT/list?t=$TOKEN")
else
  CHECK=(curl -fs "http://127.0.0.1:$PORT/list")
fi
for i in 1 2 3 4 5 6 7 8 9 10; do
  "${CHECK[@]}" >/dev/null 2>&1 && break
  sleep 0.5
done
if ! "${CHECK[@]}" >/dev/null 2>&1; then
  say "本棚サーバーが起動しませんでした。ログ: ~/Library/Logs/pdf-shelf.log"
  tail -n 20 "$HOME/Library/Logs/pdf-shelf.log" 2>/dev/null || true
  exit 1
fi

if [ "$MODE" = lan ]; then
  URL="https://$HOST_LOCAL:$PORT/?t=$TOKEN"
  CER="$HOME/Desktop/PDF-Shelf-CA.cer"
  openssl x509 -in "$TLS/ca.pem" -outform der -out "$CER"

  say "完了しました（同じネットワークから直接使うモード）"
  echo "  本棚フォルダ : $BOOKS"
  echo "  アプリの場所 : $ORIGIN"
  echo "  サーバーのアドレス（合言葉入り）:"
  echo "      $URL"
  for ip in $IPS; do echo "      https://$ip:$PORT/?t=$TOKEN   （名前で届かないとき用）"; done
  echo
  echo "【iPhone / iPad で最初に1回だけ】"
  echo "  1. デスクトップの PDF-Shelf-CA.cer を AirDrop で端末に送る"
  echo "  2. 設定 →「プロファイルがダウンロードされました」→ インストール"
  echo "  3. 設定 → 一般 → 情報 → 証明書信頼設定 →「PDF Shelf CA」をオン"
  echo "  4. アプリの「サーバー」→「追加」で、上のアドレスを貼り付ける"
  printf '%s' "$URL" | pbcopy 2>/dev/null && echo "  （アドレスはクリップボードにコピーしました）"
  open -R "$CER" 2>/dev/null || true
  exit 0
fi

# ---------- 自宅など：Tailscale で自分の端末にだけ公開する ----------
TS="$(command -v tailscale || true)"
[ -z "$TS" ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
if [ -z "$TS" ]; then
  say "tailscale コマンドが見つかりません。Tailscale アプリを起動してから再実行してください。"
  exit 1
fi
say "Tailscale で公開します（初回は HTTPS を有効にするためのリンクが表示されることがあります。開いて有効にしてください）"
"$TS" serve --bg "$PORT"

HOSTNAME_TS="$("$TS" status --json | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')"
URL="https://$HOSTNAME_TS"

say "完了しました（Tailscale 経由で使うモード）"
echo "  本棚フォルダ  : $BOOKS   （ここに PDF を入れる。サブフォルダも可）"
echo "  サーバーのアドレス: $URL"
echo "  アプリの場所  : $ORIGIN"
echo
echo "アプリのホーム画面で「サーバー」→「追加」を押し、上のアドレスを貼り付けてください。"
printf '%s' "$URL" | pbcopy 2>/dev/null && echo "（アドレスはクリップボードにコピーしました）"
