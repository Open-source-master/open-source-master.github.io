#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="$ROOT/web/build"
mkdir -p "$OUT"
CLANG_BIN="${CLANG:-clang}"
command -v "$CLANG_BIN" >/dev/null 2>&1 || { echo "Missing clang" >&2; exit 127; }
"$CLANG_BIN" --target=wasm32-unknown-unknown -O3 -flto -msimd128 -nostdlib \
  -matomics -mbulk-memory \
  -Wl,--no-entry -Wl,--export=cordial_abi_probe -Wl,--export=cordial_simd_probe \
  -Wl,--export=cordial_atomic_add -Wl,--export=CordialWebHostQueueResponse \
  -Wl,--export=CordialWebHostTryReceive -Wl,--export=CordialWebHostSharedRingAddress \
  -Wl,--export=CordialWebHostSharedRingCapacity -Wl,--export=CordialWebHostSharedRingFrameMax -Wl,--export=CordialWebHostIsAvailable \
  -Wl,--export-memory \
  -Wl,--shared-memory -Wl,--initial-memory=33554432 \
  -Wl,--max-memory=268435456 -Wl,--allow-undefined \
  -o "$OUT/cordial-abi-probe.wasm" \
  "$ROOT/web/wasm/abi-probe.c" "$ROOT/engine/blink/blink/cordial_web_host.c"
echo "Built $OUT/cordial-abi-probe.wasm"
