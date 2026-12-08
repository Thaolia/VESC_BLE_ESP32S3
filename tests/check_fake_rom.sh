#!/usr/bin/env bash
# Vérifie le faux chargeur ROM des tests avec le vrai esptool (celui d'ESP-IDF) : esptool lui écrit
# une image sans stub, par une socket TCP, et la flash du faux chargeur doit contenir cette image.
# Usage : tests/check_fake_rom.sh <image.bin> [port TCP]
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE="$1"
PORT="${2:-47231}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# shellcheck disable=SC1091
source "${IDF_PATH:-$HOME/esp/esp-idf}/export.sh" > /dev/null 2>&1

node tests/fake_rom.js "$PORT" "$WORK/flash.bin" > "$WORK/server.log" &
SERVER=$!
until grep -q listening "$WORK/server.log" 2>/dev/null; do
    kill -0 "$SERVER"
    sleep 0.1
done

python -m esptool --chip esp32s3 --port "socket://127.0.0.1:$PORT" --no-stub \
    --before no_reset --after no_reset write_flash 0x10000 "$IMAGE"
wait "$SERVER"

python3 - "$IMAGE" "$WORK/flash.bin" <<'PY'
import sys
image = open(sys.argv[1], "rb").read()
flash = open(sys.argv[2], "rb").read()
end = 0x10000 + len(image)
erased_end = 0x10000 + -(-len(image) // 0x1000) * 0x1000
assert flash[0x10000:end] == image, "image differs"
assert set(flash[end:erased_end]) <= {0xFF}, "tail of the last sector not erased"
assert set(flash[:0x10000]) == {0x5A} and set(flash[erased_end:]) == {0x5A}, "wrote outside the image"
print(f"fake ROM holds the image esptool wrote: {len(image)} bytes at 0x10000")
PY
