#!/usr/bin/env bash
# Builds the Chrome and Android packages.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/package-chrome.sh
bash scripts/package-android.sh
