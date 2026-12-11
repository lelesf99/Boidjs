#!/bin/sh
# Build the Wasm module and a single-file demo (dist/boids.html, wasm inlined as base64).
set -e
cd "$(dirname "$0")"
cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/boids.wasm web/
./bench/make-jsref.sh
mkdir -p dist
python3 - <<'PY'
import base64, re
w = 'web/'
html = open(w + 'index.html').read()
b64 = base64.b64encode(open(w + 'boids.wasm', 'rb').read()).decode()
for f in ['jsref.js', 'jsgrid.js', 'jsquad.js', 'gpusim.js', 'main.js']:
    src = open(w + f).read()
    if f == 'main.js':
        src = f'window.BOIDS_WASM_B64 = "{b64}";\n' + src
    html = html.replace(f'<script src="{f}"></script>', '<script>\n' + src + '\n</script>')
open('dist/boids.html', 'w').write(html)
print('dist/boids.html', len(html), 'bytes')
PY
