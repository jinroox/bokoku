#!/usr/bin/env bash
# オフラインサーバー用の同梱ファイルを assets/lan/ にそろえる(ビルド前に実行)
# 使い方: bash native/lan-bundle.sh [出力先]   (既定: native/android/app/src/main/assets/lan)
set -euo pipefail
R="$(cd "$(dirname "$0")/.." && pwd)"
O="${1:-$R/native/android/app/src/main/assets/lan}"
rm -rf "$O"; mkdir -p "$O/snd"
cp "$R/index.html" "$O/"
cp -r "$R/img" "$R/data" "$O/"
grep -v '^\s*#' "$R/native/lan-snd.txt" | sed '/^\s*$/d' | while IFS= read -r f; do
  mkdir -p "$O/snd/$(dirname "$f")"; cp "$R/snd/$f" "$O/snd/$f"
done
du -sh "$O"
