#!/usr/bin/env bash
# build.sh — wrapper idf.py pour VescBLEBridge (ESP32-S3-DevKitC-1 N8R8)
#
# Usage :
#   ./build.sh [commande] [port]
#
# Commandes :
#   build          Compile le projet (défaut)
#   flash [PORT]   Compile et flashe
#   monitor [PORT] Ouvre le moniteur série
#   fm [PORT]      Flash puis moniteur (flash-monitor)
#   clean          Supprime le répertoire build (fullclean)
#   size           Affiche l'empreinte mémoire (idf.py size)
#
# PORT : optionnel. Exemple : /dev/ttyACM0 ou /dev/ttyUSB0
#        Sans PORT, idf.py auto-détecte le port.
#
# ⚠  Flash depuis WSL2 : le port USB doit être exposé côté Linux.
#    Utilisez usbipd-win : usbipd attach --wsl --busid <ID>
#    L'ID est visible via : usbipd list  (depuis PowerShell)
#
set -euo pipefail

# ------------------------------------------------------------------ #
# Localise l'ESP-IDF
# ------------------------------------------------------------------ #
IDF_PATH="${IDF_PATH:-$HOME/esp/esp-idf}"
EXPORT_SH="$IDF_PATH/export.sh"

if [[ ! -f "$EXPORT_SH" ]]; then
    echo "❌  export.sh introuvable : $EXPORT_SH"
    echo "    Vérifiez IDF_PATH ou installez ESP-IDF dans ~/esp/esp-idf"
    exit 1
fi

# Change vers le répertoire du script (fonctionne même si appelé depuis ailleurs)
cd "$(dirname "$0")"

# Source l'environnement IDF (silencieux si déjà chargé)
# shellcheck disable=SC1090
source "$EXPORT_SH" > /dev/null 2>&1 || true

# ------------------------------------------------------------------ #
# set-target esp32s3 seulement si nécessaire
# ------------------------------------------------------------------ #
needs_set_target() {
    if [[ ! -f "sdkconfig" ]]; then
        return 0  # pas de sdkconfig → set-target requis
    fi
    if ! grep -q "CONFIG_IDF_TARGET_ESP32S3=y" sdkconfig 2>/dev/null; then
        return 0  # mauvaise cible → set-target requis
    fi
    return 1
}

if needs_set_target; then
    echo "→ idf.py set-target esp32s3"
    idf.py set-target esp32s3
fi

# ------------------------------------------------------------------ #
# Dispatch des commandes
# ------------------------------------------------------------------ #
CMD="${1:-build}"
PORT="${2:-}"
PORT_ARGS=()
if [[ -n "$PORT" ]]; then
    PORT_ARGS=(-p "$PORT")
fi

case "$CMD" in
    build)
        echo "→ idf.py build"
        idf.py build
        ;;
    flash)
        echo "→ idf.py flash ${PORT:-<auto>}"
        idf.py "${PORT_ARGS[@]}" flash
        ;;
    monitor)
        echo "→ idf.py monitor ${PORT:-<auto>}"
        idf.py "${PORT_ARGS[@]}" monitor
        ;;
    fm|flash-monitor)
        echo "→ idf.py flash monitor ${PORT:-<auto>}"
        idf.py "${PORT_ARGS[@]}" flash monitor
        ;;
    clean)
        echo "→ idf.py fullclean"
        idf.py fullclean
        ;;
    size)
        echo "→ idf.py build + size"
        idf.py build
        idf.py size
        ;;
    *)
        echo "Usage : $0 [build|flash|monitor|fm|clean|size] [PORT]"
        echo "  build          Compiler (défaut)"
        echo "  flash [PORT]   Compiler + flasher"
        echo "  monitor [PORT] Moniteur série"
        echo "  fm [PORT]      Flash + moniteur"
        echo "  clean          Supprimer le build"
        echo "  size           Afficher l'empreinte mémoire"
        exit 1
        ;;
esac
