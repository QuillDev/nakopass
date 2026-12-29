#!/usr/bin/env bash
set -euo pipefail

mkdir -p dist
version=$(bun -p 'require("./extension/manifest.json").version')
archive="$PWD/dist/nakopass-$version.zip"
export BLOOD=${BLOOD:-$HOME/.blood/toolchains/v0.0.24/blood}
cd blood
out=../extension/blood
rm -rf "$out"
mkdir -p "$out"
opts=()
if [[ ${NAKOPASS_DEV:-0} == 1 ]]; then opts+=(--opt 1); fi
"$BLOOD" --frozen build popup "${opts[@]}" --target wasm32-unknown-unknown --emit cdylib -o "$out/app.wasm"
"$BLOOD" --frozen build scanner "${opts[@]}" --target wasm32-unknown-unknown --emit cdylib -o "$out/scanner.wasm"
cp blood-qr/{NOTICE,LICENSE-jsQR} "$out/"
nako-native/scripts/copy-web-host.sh "$out"
cp nako-native/ui/web/page/inter{.woff2,-LICENSE.txt} "$out/"

cd ../extension
rm -f "$archive"
zip -qr "$archive" manifest.json ./*.js popup.html import.html scan.html popup.css icons/*.png LICENSE-lucide blood
unzip -tq "$archive"
