#!/bin/sh
# 產生 artifact 版：index.html 的 claude.use( 改成 __hq.use(，data.js 換成 artifact/data.js。輸出到 $1。
set -e
OUT="$1"; mkdir -p "$OUT/icons"
# 試算表 ID 不放公開 repo（自查 12/11）：從專案檔案讀，建置時才填進 artifact 版
SID=$(cat "${HQ_SID_FILE:-/mnt/project-files/hq-web/sheet-id.txt}"); [ -n "$SID" ] || { echo "缺試算表 ID 檔" >&2; exit 1; }
sed -e 's/window\.claude?\.use?\.(/__hq.use(/g' -e 's/\bclaude\.use(/__hq.use(/g' -e "s/__HQ_SID__/$SID/g" index.html > "$OUT/index.html"
sed -e 's/window\.claude?\.use?\.(/__hq.use(/g' -e 's/\bclaude\.use(/__hq.use(/g' recon.js > "$OUT/recon.js"
sed -e "s/__HQ_SID__/$SID/g" artifact/data.js > "$OUT/data.js"; cp icon.png manifest.json "$OUT/"; cp icons/*.png "$OUT/icons/"
