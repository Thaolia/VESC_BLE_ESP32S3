#!/usr/bin/env bash
# Tests sur PC : cœur C de la passerelle, puis les scripts de la page contre les simulateurs.
# Les binaires vont dans build_host/ (build/ appartient à idf.py).
set -euo pipefail
cd "$(dirname "$0")/.."

CORE="main/vesc_frame.c main/logger.c main/logger_proto.c"
FLAGS="-std=gnu11 -Wall -Wextra -Werror -g -fsanitize=address,undefined -Imain -Itests/host"
mkdir -p build_host
# shellcheck disable=SC2086
gcc $FLAGS $CORE tests/host/test_core.c -o build_host/test_core
# shellcheck disable=SC2086
gcc $FLAGS $CORE tests/host/sim.c -o build_host/sim

./build_host/test_core
node --test tests/test_gateway.js tests/test_flash.js tests/test_pages.js tests/test_analysis.js
