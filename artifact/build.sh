#!/bin/sh
# 產生 artifact 版：index.html 的 claude.use( 改成 __hq.use(，data.js 換成 artifact/data.js。輸出到 $1。
set -e
OUT="$1"; mkdir -p "$OUT/icons"
sed -e 's/window\.claude?\.use?\.(/__hq.use(/g' -e 's/\bclaude\.use(/__hq.use(/g' index.html > "$OUT/index.html"
sed -e 's/window\.claude?\.use?\.(/__hq.use(/g' -e 's/\bclaude\.use(/__hq.use(/g' recon.js > "$OUT/recon.js"
cp artifact/data.js "$OUT/data.js"; cp icon.png manifest.json "$OUT/"; cp icons/*.png "$OUT/icons/"
