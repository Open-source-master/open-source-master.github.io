#!/usr/bin/env bash
set -euo pipefail

WEB_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
: "${BLINK_MJS:?Set BLINK_MJS to the generated Cordial Blink Emscripten .mjs loader}"
: "${BLINK_WASM:?Set BLINK_WASM to the generated Cordial Blink .wasm binary}"
: "${CORDIAL_RUN:?Set CORDIAL_RUN to the built x86-64 guest cordial-run ELF}"

for artifact in "$BLINK_MJS" "$BLINK_WASM" "$CORDIAL_RUN"; do
  [[ -f "$artifact" ]] || { echo "Missing runtime artifact: $artifact" >&2; exit 1; }
done

if command -v readelf >/dev/null 2>&1; then
  machine="$(readelf -h "$CORDIAL_RUN" | awk -F: '/Machine:/ { sub(/^[[:space:]]+/, "", $2); print $2; exit }')"
  [[ "$machine" == *"X86-64"* ]] || {
    echo "cordial-run must be an x86-64 guest ELF; readelf reports: ${machine:-unknown}" >&2
    exit 1
  }
fi

mkdir -p "$WEB_DIR/build"
install -m 0644 "$BLINK_MJS" "$WEB_DIR/build/cordial-blink.mjs"
install -m 0644 "$BLINK_WASM" "$WEB_DIR/build/cordial-blink.wasm"
install -m 0755 "$CORDIAL_RUN" "$WEB_DIR/build/cordial-run"
printf 'Staged browser runtime artifacts in %s/build\n' "$WEB_DIR"
printf 'Blink loader: %s bytes\n' "$(wc -c < "$WEB_DIR/build/cordial-blink.mjs")"
printf 'Blink Wasm:   %s bytes\n' "$(wc -c < "$WEB_DIR/build/cordial-blink.wasm")"
printf 'cordial-run:  %s bytes\n' "$(wc -c < "$WEB_DIR/build/cordial-run")"

# ---- x86-64 sysroot ---------------------------------------------------------
# cordial-run is a dynamically linked ELF: before it runs a single line, the
# kernel (here Blink) must find its interpreter and every DT_NEEDED library.
# Copy that closure, at the absolute paths ldd reports, so the browser worker can
# mount it into Blink's filesystem. The libraries come from the build machine's
# glibc; build and stage on the same system (or a container of it).
SYSROOT="$WEB_DIR/build/sysroot"
rm -rf "$SYSROOT" "$WEB_DIR/build/sysroot.json"
if command -v ldd >/dev/null 2>&1 && ! ldd "$CORDIAL_RUN" 2>&1 | grep -q "not a dynamic executable"; then
  mkdir -p "$SYSROOT"
  while read -r lib; do
    [[ -n "$lib" && -f "$lib" ]] || continue
    mkdir -p "$(dirname "$SYSROOT$lib")" && cp -L "$lib" "$SYSROOT$lib" && chmod 0755 "$SYSROOT$lib"
  done < <(ldd "$CORDIAL_RUN" | awk '$3 ~ /^\// { print $3 } $1 ~ /^\/lib64\/ld-linux/ { print $1 }')
  # The interpreter is requested at /lib64/ld-linux-x86-64.so.2; keep it at both its real and requested path.
  loader="$(readelf -l "$CORDIAL_RUN" | awk -F'[][]' '/Requesting program interpreter/ { sub(/^[^:]*: /, "", $2); print $2 }')"
  if [[ -n "$loader" && -e "$loader" ]]; then mkdir -p "$(dirname "$SYSROOT$loader")" && cp -L "$loader" "$SYSROOT$loader" && chmod 0755 "$SYSROOT$loader"; fi
  python3 - "$SYSROOT" "$WEB_DIR/build/sysroot.json" <<'PY'
import hashlib, json, os, sys
root, out = sys.argv[1], sys.argv[2]
files = []
for base, _, names in os.walk(root):
    for name in sorted(names):
        full = os.path.join(base, name); data = open(full, 'rb').read()
        files.append({"path": "/" + os.path.relpath(full, root), "size": len(data), "sha256": hashlib.sha256(data).hexdigest()})
files.sort(key=lambda f: f["path"])
json.dump({"version": 1, "files": files}, open(out, "w"), indent=1)
print(f"Sysroot: {len(files)} files, {sum(f['size'] for f in files) // 1048576} MiB")
PY
else
  printf 'cordial-run is statically linked; no sysroot needed\n'
fi
