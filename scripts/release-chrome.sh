#!/usr/bin/env bash
# Builds and signs the Chrome zip and the Windows updater, then publishes both to `chrome-latest`.
# Usage: scripts/release-chrome.sh [--dry-run]
# NAKOPASS_UPDATER_KEY and NAKOPASS_UPDATER_KEY_PASSWORD come from the Nako vault when unset.
set -euo pipefail

cd "$(dirname "$0")/.."
repo=QuillDev/nakopass
tag=chrome-latest
base="https://github.com/$repo/releases/download/$tag"

if [[ -z ${NAKOPASS_UPDATER_KEY:-} ]]; then
  exec nako secret run NAKOPASS_UPDATER_KEY -- bash "$PWD/scripts/release-chrome.sh" "$@"
fi
if [[ -z ${NAKOPASS_UPDATER_KEY_PASSWORD:-} ]]; then
  exec nako secret run NAKOPASS_UPDATER_KEY_PASSWORD -- bash "$PWD/scripts/release-chrome.sh" "$@"
fi
if [[ -n $(git status --porcelain) ]]; then
  echo 'Commit your changes first.' >&2
  exit 1
fi

version=$(jq -r .version extension/manifest.json)
live=$(curl -fsSL "$base/latest.json" 2>/dev/null | jq -r .version || true)
if [[ $version == "$live" ]]; then
  echo "$version is already live. Raise the version in extension/manifest.json." >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Builds don't need the signing key.
env -u NAKOPASS_UPDATER_KEY -u NAKOPASS_UPDATER_KEY_PASSWORD bash scripts/package-chrome.sh
(cd updater && env -u NAKOPASS_UPDATER_KEY -u NAKOPASS_UPDATER_KEY_PASSWORD \
  cargo xwin build --locked --release --target x86_64-pc-windows-msvc)

name="nakopass-$version-canary.$(date -u +%Y%m%d%H%M%S).$(git rev-parse --short=7 HEAD)-chrome.zip"
zip="dist/$name"
mv "dist/nakopass-$version.zip" "$zip"
cp "${CARGO_TARGET_DIR:-updater/target}/x86_64-pc-windows-msvc/release/nakopass-updater.exe" dist/

(umask 077 && printf '%s' "$NAKOPASS_UPDATER_KEY" | base64 -d > "$work/key")
printf '%s\n' "$NAKOPASS_UPDATER_KEY_PASSWORD" |
  minisign -Sm "$zip" -s "$work/key" -x "$work/sig" -t "version:$version" >/dev/null
minisign -Vm "$zip" -p clients/pubkey.txt -x "$work/sig" >/dev/null
jq -n --arg version "$version" --arg url "$base/$name" --rawfile signature "$work/sig" \
  '{$version, $url, $signature}' > dist/latest.json

if [[ ${1:-} == --dry-run ]]; then
  echo "Built $zip"
  exit 0
fi
# The manifest goes last so the updater never sees a missing file.
gh release upload "$tag" -R "$repo" "$zip"
gh release upload "$tag" -R "$repo" dist/nakopass-updater.exe --clobber
gh release upload "$tag" -R "$repo" dist/latest.json --clobber
echo "Published $version"
