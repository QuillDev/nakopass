#!/usr/bin/env bash
set -euo pipefail

mkdir -p dist
version=$(bun -p 'require("./extension/manifest.json").version')
archive="$PWD/dist/nakopass-$version.zip"
export BLOOD=${BLOOD:-$HOME/.blood/toolchains/v0.0.27/blood}
cd blood
out=../extension/blood
opts=(--frozen)
if [[ ${NAKOPASS_DEV:-0} == 1 ]]; then opts+=(--opt 1); fi
nako-native/scripts/build-extension.sh popup ../extension "${opts[@]}"
"$BLOOD" build scanner "${opts[@]}" --target wasm32-unknown-unknown --emit cdylib -o "$out/scanner.wasm"
cp blood-qr/{NOTICE,LICENSE-jsQR} "$out/"

cd ../extension
rm -f "$archive"
zip -qr "$archive" manifest.json ./*.js popup.html import.html scan.html ./*.css icons/*.png LICENSE-lucide blood -x '*.test.js'
unzip -tq "$archive"
