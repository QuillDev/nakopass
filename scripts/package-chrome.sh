#!/bin/sh
set -eu
mkdir -p dist
version=$(bun -p 'require("./extension/manifest.json").version')
archive="$PWD/dist/nakopass-$version.zip"
cd clients
cargo build --release --locked --target wasm32-unknown-unknown
assets=$(cargo metadata --locked --format-version 1 --filter-platform wasm32-unknown-unknown | python3 -c 'import json,sys,pathlib; print(next(pathlib.Path(p["manifest_path"]).parent / "assets/web" for p in json.load(sys.stdin)["packages"] if p["name"]=="rune"))')
rm -rf ../extension/rune
wasm-bindgen --target web --no-typescript --remove-name-section --out-dir ../extension/rune --out-name app \
  "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/nakopass.wasm"
cd ../extension
cp "$assets"/Inter-*.ttf rune/
rm -f "$archive"
zip -qr "$archive" manifest.json ./*.js popup.html popup.css icons/*.png LICENSE-lucide rune
unzip -tq "$archive"
