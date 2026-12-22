#!/usr/bin/env bash
# unregister-build-artifacts.sh — 取消登記打包過程留下的 macOS Shinkansen.app
#
# 為什麼需要:xcodebuild archive 會用 lsregister 把 DerivedData 內的中間產物
# Shinkansen.app 登記進 LaunchServices,Safari 因此在擴充功能清單多出一個空白圖示的
# Shinkansen。archive 完該檔案已被搬走,登記卻留著,不會自己消失。
#
# 只處理路徑在 Xcode DerivedData 或打包暫存區($TMPDIR/shinkansen-build)底下的登記,
# 正式安裝的 /Applications/Shinkansen.app 不會被碰到。只取消登記,不刪任何檔案。
# 失敗只警告、一律 exit 0,不影響打包結果。
#
# 由 safari-build.sh / safari-build-devid.sh 以 trap EXIT 呼叫(打包中途失敗也會清),
# 也可手動執行:./safari-app/unregister-build-artifacts.sh
set -uo pipefail

LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
TMP_ROOT="${TMPDIR:-/tmp}"
TMP_ROOT="${TMP_ROOT%/}"

list_stale() {
  "$LSREGISTER" -dump 2>/dev/null \
    | sed -nE 's/^path:[[:space:]]+(.*\/Shinkansen\.app) \(0x[0-9a-f]+\)$/\1/p' \
    | sort -u \
    | while IFS= read -r app; do
        case "$app" in
          "$HOME/Library/Developer/Xcode/DerivedData/"*|"$TMP_ROOT/shinkansen-build/"*|"/private$TMP_ROOT/shinkansen-build/"*)
            printf '%s\n' "$app" ;;
        esac
      done
}

STALE="$(list_stale)"
if [ -z "$STALE" ]; then
  echo "==> Safari 擴充功能登記:沒有打包殘留"
  exit 0
fi

while IFS= read -r app; do
  echo "==> 取消登記打包殘留:$app"
  pluginkit -r "$app/Contents/PlugIns/Shinkansen Extension.appex" >/dev/null 2>&1 || true
  "$LSREGISTER" -u "$app" >/dev/null 2>&1 || true
done <<< "$STALE"

LEFT="$(list_stale)"
if [ -n "$LEFT" ]; then
  echo "⚠️  仍有殘留登記(不影響打包結果,可稍後重跑本 script):" >&2
  echo "$LEFT" >&2
fi
exit 0
