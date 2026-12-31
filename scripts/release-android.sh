#!/usr/bin/env bash
# Builds a release-signed Android arm64 APK, signs it with the nakopass minisign
# updater key, and publishes both the APK and `latest.json` to GitHub Releases.
#
# Usage:
#   scripts/release-android.sh [--dry-run] [--version <ver>] [--out-dir <dir>]
#
# Env (pulled from Nako vault via `nako secret run` when unset):
#   NAKOPASS_ANDROID_KEYSTORE
#   NAKOPASS_ANDROID_KEYSTORE_PASSWORD
#   NAKOPASS_UPDATER_KEY
#   NAKOPASS_UPDATER_KEY_PASSWORD
# Optional env:
#   GH_REPO        default: QuillDev/nakopass
#   RELEASE_TAG    default: android-latest
#   ANDROID_HOME   default: ~/.local/share/android-toolchain/sdk
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"

GH_REPO="${GH_REPO:-QuillDev/nakopass}"
RELEASE_TAG="${RELEASE_TAG:-android-latest}"
ANDROID_HOME="${ANDROID_HOME:-$HOME/.local/share/android-toolchain/sdk}"
DRY_RUN=0
EXPLICIT_VERSION=""
OUT_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --version)
      shift
      EXPLICIT_VERSION="${1:?--version requires a value}"
      ;;
    --out-dir)
      shift
      OUT_DIR="${1:?--out-dir requires a value}"
      ;;
    -h|--help)
      sed -n '2,17p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

for cmd in git gh jq minisign kotlinc java keytool python3 base64 sha256sum; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Required tool not found in PATH: $cmd" >&2
    exit 1
  fi
done

if [[ ! -d "$ANDROID_HOME" ]]; then
  echo "Android SDK not found at ANDROID_HOME=$ANDROID_HOME" >&2
  exit 1
fi

SHORT_SHA=$(git rev-parse --short=7 HEAD)
PUBLISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
VERSION_CODE="${VERSION_CODE:-$(( $(date -u +%s) / 60 ))}"
SUBJECT=$(git log -1 --format=%s)
NOTES="${NOTES:-${SUBJECT} (${SHORT_SHA})}"

if [[ -n "$EXPLICIT_VERSION" ]]; then
  VERSION="$EXPLICIT_VERSION"
else
  BASE_VER=$(sed -nE 's/^version = "([0-9]+\.[0-9]+\.[0-9]+).*"/\1/p' clients/Cargo.toml | head -n1)
  BASE_VER="${BASE_VER:-0.3.0}"
  VERSION="${BASE_VER}-canary.$(date -u +%Y%m%d%H%M%S).${SHORT_SHA}"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

dist_dir="${OUT_DIR:-$ROOT/dist}"
mkdir -p "$dist_dir"
asset_name="nakopass-${VERSION}-android-arm64.apk"
apk_path="$dist_dir/$asset_name"

pkg_cmd=(bash "$ROOT/scripts/package-android.sh" arm64-v8a)
if [[ -z "${NAKOPASS_ANDROID_KEYSTORE_PASSWORD:-}" ]]; then
  pkg_cmd=(nako secret run NAKOPASS_ANDROID_KEYSTORE_PASSWORD -- "${pkg_cmd[@]}")
fi
if [[ -z "${NAKOPASS_ANDROID_KEYSTORE:-}" ]]; then
  pkg_cmd=(nako secret run NAKOPASS_ANDROID_KEYSTORE -- "${pkg_cmd[@]}")
fi

echo "Building signed APK $asset_name (versionCode=$VERSION_CODE)..."
ANDROID_HOME="$ANDROID_HOME" \
VERSION="$VERSION" \
VERSION_CODE="$VERSION_CODE" \
OUT_APK="$apk_path" \
"${pkg_cmd[@]}"

sign_cmd=(
  bash -c '
    set -euo pipefail
    key_file="$1"
    apk_path="$2"
    sig_file="$3"
    trusted_comment="$4"
    printf "%s" "$NAKOPASS_UPDATER_KEY" | base64 -d > "$key_file"
    chmod 600 "$key_file"
    printf "%s\n" "$NAKOPASS_UPDATER_KEY_PASSWORD" \
      | minisign -Sm "$apk_path" -s "$key_file" -x "$sig_file" -t "$trusted_comment" >/dev/null
  ' _
  "$work/updater.key"
  "$apk_path"
  "$work/apk.minisig"
  "$(printf 'timestamp:%s\tfile:%s\tversion:%s' "$(date -u +%s)" "$asset_name" "$VERSION")"
)
if [[ -z "${NAKOPASS_UPDATER_KEY_PASSWORD:-}" ]]; then
  sign_cmd=(nako secret run NAKOPASS_UPDATER_KEY_PASSWORD -- "${sign_cmd[@]}")
fi
if [[ -z "${NAKOPASS_UPDATER_KEY:-}" ]]; then
  sign_cmd=(nako secret run NAKOPASS_UPDATER_KEY -- "${sign_cmd[@]}")
fi

echo "Signing APK with minisign..."
"${sign_cmd[@]}"
minisign -Vm "$apk_path" -p "$ROOT/clients/pubkey.txt" -x "$work/apk.minisig" >/dev/null

sig_b64=$(base64 -w0 "$work/apk.minisig")
sha=$(sha256sum "$apk_path" | cut -d' ' -f1)
size=$(stat -c %s "$apk_path")
url="https://github.com/$GH_REPO/releases/download/$RELEASE_TAG/$asset_name"

manifest="$dist_dir/latest.json"
jq -n \
  --arg ver "$VERSION" \
  --arg pub "$PUBLISHED_AT" \
  --arg notes "$NOTES" \
  --arg url "$url" \
  --arg sig "$sig_b64" \
  --arg sha "$sha" \
  --argjson size "$size" \
  '{
    version: $ver,
    published_at: $pub,
    notes: $notes,
    platforms: {
      "android-arm64": {
        version: $ver,
        url: $url,
        signature: $sig,
        sha256: $sha,
        size: $size,
        notes: $notes
      }
    }
  }' > "$manifest"

if [[ "$DRY_RUN" == "1" ]]; then
  echo "Dry run complete:"
  echo "  APK:      $apk_path ($size bytes, sha256=$sha)"
  echo "  Manifest: $manifest"
  exit 0
fi

if ! gh release view "$RELEASE_TAG" -R "$GH_REPO" >/dev/null 2>&1; then
  gh release create "$RELEASE_TAG" -R "$GH_REPO" \
    --title "nakopass Android" \
    --notes "$NOTES" \
    --prerelease \
    --latest=false \
    --target "$(git rev-parse HEAD)"
fi

# Upload the versioned APK BEFORE swapping latest.json so clients never see a broken URL.
gh release upload "$RELEASE_TAG" -R "$GH_REPO" "$apk_path" --clobber
gh release upload "$RELEASE_TAG" -R "$GH_REPO" "$manifest" --clobber
gh release edit "$RELEASE_TAG" -R "$GH_REPO" --notes "$NOTES" >/dev/null

# Keep the newest 2 versioned APKs so in-flight downloads never 404.
mapfile -t stale < <(
  gh release view "$RELEASE_TAG" -R "$GH_REPO" --json assets \
    | jq -r '[.assets[] | select(.name | endswith("-android-arm64.apk"))] | sort_by(.updatedAt) | reverse | .[2:] | .[].name'
)
for old_name in "${stale[@]}"; do
  [[ -n "$old_name" ]] || continue
  gh release delete-asset "$RELEASE_TAG" "$old_name" -R "$GH_REPO" --yes || true
done

echo "Published $VERSION to $GH_REPO ($RELEASE_TAG)"
echo "  APK:      $apk_path"
echo "  URL:      $url"
