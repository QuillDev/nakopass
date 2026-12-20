#!/usr/bin/env bash
set -euo pipefail

mkdir -p dist
version=$(bun -p 'require("./extension/manifest.json").version')
archive="$PWD/dist/nakopass-$version.zip"

if [[ -z ${CARGO_TARGET_DIR:-} ]]; then
  base_target="$PWD/clients/target"
  target_dir="$base_target/chrome"
  mkdir -p "$target_dir"
  if [[ -d "$base_target/wasm32-unknown-unknown" && ! -e "$target_dir/wasm32-unknown-unknown" ]]; then
    mv "$base_target/wasm32-unknown-unknown" "$target_dir/wasm32-unknown-unknown"
  fi
  if [[ -d "$base_target/release" && ! -e "$target_dir/release" ]]; then
    cp -a --reflink=auto "$base_target/release" "$target_dir/release" 2>/dev/null \
      || cp -a "$base_target/release" "$target_dir/release"
  fi
else
  target_dir="$CARGO_TARGET_DIR"
fi

cargo_flags=(--release --locked --target wasm32-unknown-unknown)
if [[ ${CARGO_OFFLINE:-0} == 1 ]]; then
  cargo_flags+=(--offline)
fi

cd clients
CARGO_TARGET_DIR="$target_dir" cargo build "${cargo_flags[@]}"
assets=$(cargo metadata --locked --offline --format-version 1 --filter-platform wasm32-unknown-unknown | python3 -c 'import json,sys,pathlib; print(next(pathlib.Path(p["manifest_path"]).parent / "assets/web" for p in json.load(sys.stdin)["packages"] if p["name"]=="rune"))')
rm -rf ../extension/rune
wasm-bindgen --target web --no-typescript --remove-name-section --out-dir ../extension/rune --out-name app \
  "$target_dir/wasm32-unknown-unknown/release/nakopass.wasm"
cd ../extension
cp "$assets"/Inter-*.ttf rune/
rm -f "$archive"
zip -qr "$archive" manifest.json ./*.js popup.html import.html popup.css icons/*.png LICENSE-lucide rune
unzip -tq "$archive"
