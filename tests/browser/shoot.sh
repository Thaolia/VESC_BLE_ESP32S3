#!/usr/bin/env bash
# Pilote les pages dans Chrome headless avec le faux matériel de mock.js, et garde pour chaque
# scénario ce que la page a montré (JSON) et une capture d'écran, dans build_host/webtest/.
# Simulation seulement : ni la vraie radio, ni le vrai port série.
# Usage : tests/browser/shoot.sh <page> <scène> <langue> [largeur]   ex. logger.html running fr 390
set -euo pipefail
cd "$(dirname "$0")/../.."

CHROME="${CHROME:-/mnt/c/Program Files/Google/Chrome/Application/chrome.exe}"
PAGE="$1"; SCENE="$2"; LANGUAGE="$3"; WIDTH="${4:-1100}"
OUT=build_host/webtest
mkdir -p "$OUT"

python3 - "$OUT" <<'PY'
import pathlib, shutil, sys
out = pathlib.Path(sys.argv[1]); web = pathlib.Path("src/web"); here = pathlib.Path("tests/browser")
for name in ("plate.css", "gateway.js", "esp_flash.js", "vesc.js", "sampled.html"):
    shutil.copy(web / name, out / name)
mock = f"<script>{(here / 'mock.js').read_text(encoding='utf-8')}</script>\n"
driver = f"<script>{(here / 'driver.js').read_text(encoding='utf-8')}</script>\n</body>"
for name in ("index.html", "logger.html", "flash.html"):
    html = (web / name).read_text(encoding="utf-8")
    assert html.count("<script") >= 1 and html.count("</body>") == 1
    html = html.replace("<script", mock + "<script", 1).replace("</body>", driver)
    (out / name).write_text(html, encoding="utf-8")
PY

STEM="${PAGE%.html}_${SCENE}_${LANGUAGE}_${WIDTH}"
URL="file:///$(wslpath -m "$PWD/$OUT/$PAGE")?scene=$SCENE&lang=$LANGUAGE"
# Sous la largeur minimale d'une fenêtre, la page est montrée dans un cadre de la largeur voulue.
if [ "$WIDTH" -lt 600 ]; then
    printf '<!DOCTYPE html><body style="margin:0;background:#888"><iframe src="%s" style="width:%spx;height:2000px;border:0"></iframe>' \
        "$PAGE?scene=$SCENE&lang=$LANGUAGE" "$WIDTH" > "$OUT/frame.html"
    SHOT_URL="file:///$(wslpath -m "$PWD/$OUT/frame.html")"
else
    SHOT_URL="$URL"
fi

"$CHROME" --headless=new --disable-gpu --virtual-time-budget=90000 --dump-dom "$URL" 2>/dev/null \
    | python3 -c "import sys,re,html,json; m=re.search(r'<pre id=\"selftest\"[^>]*>(.*?)</pre>', sys.stdin.read(), re.S); print(json.dumps(json.loads(html.unescape(m.group(1))), ensure_ascii=False, indent=1) if m else 'NO SELFTEST')" \
    > "$OUT/$STEM.json"
"$CHROME" --headless=new --disable-gpu --hide-scrollbars --virtual-time-budget=90000 --window-size="$( [ "$WIDTH" -lt 600 ] && echo 600 || echo "$WIDTH" ),2000" \
    --screenshot="$(wslpath -w "$PWD/$OUT/$STEM.png")" "$SHOT_URL" > /dev/null 2>&1
echo "$OUT/$STEM.json"
