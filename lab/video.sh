#!/usr/bin/env bash
# Puts the recordings of both phones side by side: Ali on the left, the shopkeeper on the right.
set -euo pipefail
cd "${OUT:-out}"
seconds() { ffprobe -v error -show_entries format=duration -of csv=p=0 "$1"; }
# Both recordings end together but do not start together, so the longer one loses its extra beginning.
read -r A S < <(awk -v a="$(seconds ali.webm)" -v s="$(seconds shop.webm)" 'BEGIN { m = a < s ? a : s; print a - m, s - m }')
ffmpeg -y -loglevel error -ss "$A" -i ali.webm -ss "$S" -i shop.webm -filter_complex \
  "[0:v]pad=iw+40:ih+40:20:20:color=0x10231f[a];[1:v]pad=iw+40:ih+40:20:20:color=0x10231f[s];[a][s]hstack=shortest=1,fps=25,format=yuv420p" \
  -c:v libx264 -crf 23 -movflags +faststart demo.mp4
rm -f *.webm
