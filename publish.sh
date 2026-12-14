#!/bin/bash
# このフォルダを GitHub Pages で公開する。
# 使い方: ターミナルで  bash このファイルのパス  [リポジトリ名(省略時 pdf)]
set -e
cd "$(dirname "$0")"
REPO="${1:-pdf}"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

# 1. git
if ! xcode-select -p >/dev/null 2>&1 && ! command -v git >/dev/null 2>&1; then
  say "git が入っていません。表示されるダイアログで「インストール」を押し、終わったらもう一度このコマンドを実行してください。"
  xcode-select --install || true
  exit 1
fi

# 2. GitHub CLI (gh)
if ! command -v gh >/dev/null 2>&1; then
  if command -v brew >/dev/null 2>&1; then
    say "GitHub CLI を入れます…"
    brew install gh
  else
    say "GitHub CLI が必要です。https://cli.github.com/ から macOS 用をダウンロードして入れ、もう一度実行してください。"
    open "https://cli.github.com/" || true
    exit 1
  fi
fi

# 3. GitHub にログイン（初回だけブラウザが開く）
if ! gh auth status >/dev/null 2>&1; then
  say "GitHub にログインします。表示される8桁のコードをコピーしてから Enter を押し、開いたブラウザに貼り付けてください。"
  gh auth login --hostname github.com --git-protocol https --web
fi
gh auth setup-git >/dev/null 2>&1 || true
USER_NAME="$(gh api user -q .login)"

# 4. コミットして push
# 自宅・職場など複数の Mac から公開してよい。このフォルダの中身を「最新」として GitHub の上に重ねる
# （最後に公開した Mac の中身が公開される）
if [ ! -d .git ]; then git init -q -b main; fi
git branch -M main 2>/dev/null || true
REPO_EXISTS=no
gh repo view "$USER_NAME/$REPO" >/dev/null 2>&1 && REPO_EXISTS=yes
if [ "$REPO_EXISTS" = yes ]; then
  git remote get-url origin >/dev/null 2>&1 || git remote add origin "https://github.com/$USER_NAME/$REPO.git"
  if git fetch -q origin main 2>/dev/null; then
    git reset -q --soft origin/main   # 履歴だけ GitHub に合わせる（手元のファイルはそのまま）
  fi
fi

# 版の番号を付ける（sw.js が変わることで、iPhone/iPad 側が新しい版を確実に取り込む）
STAMP="$(date '+%Y%m%d-%H%M')"
perl -pi -e "s/^const VERSION = '.*?';/const VERSION = '$STAMP';/" sw.js
say "版 $STAMP として公開します（$(scutil --get ComputerName 2>/dev/null || hostname -s) から）"
git add -A
git -c user.name="$USER_NAME" -c user.email="$USER_NAME@users.noreply.github.com" \
  commit -q -m "PDF reader $STAMP" || true

if [ "$REPO_EXISTS" = yes ]; then
  say "リポジトリ $USER_NAME/$REPO に送ります…"
  git push -u origin main
else
  say "リポジトリ $USER_NAME/$REPO を作って送ります…"
  gh repo create "$REPO" --public --source=. --remote=origin --push
fi

# 5. GitHub Pages を有効化（すでに有効なら何もしない）
gh api -X POST "repos/$USER_NAME/$REPO/pages" \
  -f "source[branch]=main" -f "source[path]=/" >/dev/null 2>&1 || true

# 6. 公開が終わるのを待つ（最大3分）
URL="https://$USER_NAME.github.io/$REPO/"
say "公開の準備中です（1〜2分かかります）…"
for i in $(seq 1 36); do
  if curl -fsI "$URL" >/dev/null 2>&1; then
    say "公開されました: $URL"
    say "iPad の Safari でこのアドレスを開き、共有ボタン →「ホーム画面に追加」してください。"
    exit 0
  fi
  sleep 5
done
say "まだ準備中のようです。数分後に $URL を開いてみてください。"
