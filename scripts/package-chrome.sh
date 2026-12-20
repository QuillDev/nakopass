#!/bin/sh
set -eu
mkdir -p dist
version=$(bun -p 'require("./extension/manifest.json").version')
archive="$PWD/dist/nakopass-$version.zip"
rm -f "$archive"
(cd extension && zip -q "$archive" manifest.json *.js popup.html popup.css icons/*.png LICENSE-lucide)
unzip -tq "$archive"
