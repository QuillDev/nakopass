#!/usr/bin/env bash
# Builds and signs the nakopass Android APK.
# Uses release signing when NAKOPASS_ANDROID_KEYSTORE + NAKOPASS_ANDROID_KEYSTORE_PASSWORD
# are set; otherwise falls back to a local preview keystore separate from Nako's release keys.
set -euo pipefail
: "${ANDROID_HOME:?Set ANDROID_HOME to the SDK directory}"
ndk=${ANDROID_NDK_HOME:-$(ls -d "$ANDROID_HOME"/ndk/* | sort -V | tail -1)}
bin="$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin"
tools=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
jar="$ANDROID_HOME/platforms/android-36/android.jar"
api=26

kotlinc_real=$(readlink -f "$(command -v kotlinc)")
kotlin_home=$(cd "$(dirname "$kotlinc_real")/.." && pwd)
stdlib=""
for candidate in \
  "$kotlin_home/lib/kotlin-stdlib.jar" \
  "$kotlin_home/libexec/lib/kotlin-stdlib.jar" \
  /usr/share/kotlinc/lib/kotlin-stdlib.jar; do
  if [[ -f $candidate ]]; then
    stdlib="$candidate"
    break
  fi
done

case ${1:-arm64-v8a} in
    arm64-v8a) abi=arm64-v8a; target=aarch64-linux-android;;
    x86_64) abi=x86_64; target=x86_64-linux-android;;
    *) echo 'Expected arm64-v8a or x86_64' >&2; exit 2;;
esac

base_ver=$(sed -nE 's/^version = "([^"]+)"/\1/p' clients/Cargo.toml | head -n1)
version="${VERSION:-${base_ver:-0.3.0}}"
version_code="${VERSION_CODE:-3}"

out="${OUT_APK:-$PWD/dist/nakopass-$abi.apk}"
mkdir -p "$(dirname "$out")"

if [[ -z ${CARGO_TARGET_DIR:-} ]]; then
  base_target="$PWD/clients/target"
  target_dir="$base_target/android-$abi"
  mkdir -p "$target_dir"
  if [[ -d "$base_target/$target" && ! -e "$target_dir/$target" ]]; then
    mv "$base_target/$target" "$target_dir/$target"
  fi
  if [[ -d "$base_target/release" && ! -e "$target_dir/release" ]]; then
    cp -a --reflink=auto "$base_target/release" "$target_dir/release" 2>/dev/null \
      || cp -a "$base_target/release" "$target_dir/release"
  fi
else
  target_dir="$CARGO_TARGET_DIR"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd clients
cc="$bin/${target}${api}-clang"
key=${target//-/_}
export "CC_$key=$cc" "AR_$key=$bin/llvm-ar" "CARGO_TARGET_${key^^}_LINKER=$cc"
export NAKOPASS_VERSION="$version"

cargo_flags=(--release --locked --target "$target")
if [[ ${CARGO_OFFLINE:-0} == 1 ]]; then
  cargo_flags+=(--offline)
fi
CARGO_TARGET_DIR="$target_dir" cargo build "${cargo_flags[@]}"

rune=$(cargo metadata --locked --offline --format-version 1 --filter-platform "$target" | python3 -c 'import json,sys,pathlib; print(next(pathlib.Path(p["manifest_path"]).parent for p in json.load(sys.stdin)["packages"] if p["name"]=="rune"))')
so="$target_dir/$target/release/libnakopass.so"
python3 "$rune/../../scripts/check_android_so.py" --so "$so" --clang "$cc" --nm "$bin/llvm-nm" --readelf "$bin/llvm-readelf" --require-symbol JNI_OnLoad

mkdir -p "$work/dex" "$work/res/drawable-nodpi" "$work/apk/lib/$abi" "$work/gen" "$work/r-classes"
cp ../extension/icons/icon-128.png "$work/res/drawable-nodpi/icon.png"
if [[ -d android/res ]]; then
  cp -a android/res/. "$work/res/"
fi
cp "$so" "$work/apk/lib/$abi/"

sed \
  -e "s/@VERSION_CODE@/$version_code/g" \
  -e "s/@VERSION_NAME@/$version/g" \
  android/AndroidManifest.xml > "$work/AndroidManifest.xml"

"$tools/aapt2" compile --dir "$work/res" -o "$work/res.zip"
"$tools/aapt2" link \
  -I "$jar" \
  --manifest "$work/AndroidManifest.xml" \
  --version-code "$version_code" \
  --version-name "$version" \
  --java "$work/gen" \
  -o "$work/raw.apk" \
  "$work/res.zip"

kt_sources=(
  "$rune"/android/src/main/java/dev/rune/*.kt
  android/*.kt
)

res_sources=()
if [[ -d android/res ]]; then
  while IFS= read -r res_file; do
    res_sources+=("$res_file")
  done < <(find android/res -type f | sort)
fi

dex_cache_dir=${ANDROID_DEX_CACHE_DIR-${XDG_CACHE_HOME:-$HOME/.cache}/nakopass/android-dex}
dex_cache_entry=""
if [[ -n $dex_cache_dir ]]; then
  dex_cache_key=$(
    python3 - "$api" "$jar" "$stdlib" "$kotlin_home" "$tools" "$work/gen/bot/nako/pass/R.java" "${kt_sources[@]}" "${res_sources[@]}" <<'PY'
import hashlib, os, sys

api, android_jar, kotlin_stdlib, kotlin_home, build_tools, r_java = sys.argv[1:7]
extra_sources = sorted(sys.argv[7:])
h = hashlib.sha256()

def hash_tag(tag, text):
    h.update(tag.encode())
    h.update(b"\0")
    h.update(text.encode())
    h.update(b"\0")

def hash_file(tag, path):
    if not path or not os.path.isfile(path):
        hash_tag(tag, "")
        return
    h.update(tag.encode())
    h.update(b"\0")
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    h.update(b"\0")

hash_tag("schema", "v2")
hash_tag("api", api)
hash_file("android.jar", android_jar)
hash_file("kotlin-stdlib", kotlin_stdlib)
hash_file("kotlinc-build", os.path.join(kotlin_home, "build.txt"))
hash_file("kotlin-compiler", os.path.join(kotlin_home, "lib", "kotlin-compiler.jar"))
hash_file("d8-bin", os.path.join(build_tools, "d8"))
hash_file("d8-jar", os.path.join(build_tools, "lib", "d8.jar"))
hash_file("R.java", r_java)
for src in extra_sources:
    hash_tag("src-name", f"{os.path.basename(os.path.dirname(src))}/{os.path.basename(src)}")
    hash_file("src-body", src)
print(h.hexdigest())
PY
  )
  dex_cache_entry="$dex_cache_dir/$dex_cache_key"
fi

if [[ -n $dex_cache_entry && -f "$dex_cache_entry/.ready" ]] && compgen -G "$dex_cache_entry/classes*.dex" >/dev/null; then
  echo "Using cached Kotlin/dex host (${dex_cache_key::12})..."
  touch "$dex_cache_entry" 2>/dev/null || true
  cp "$dex_cache_entry"/classes*.dex "$work/apk/"
else
  javac --release 11 -d "$work/r-classes" "$work/gen/bot/nako/pass/R.java"
  jar cf "$work/r.jar" -C "$work/r-classes" .
  kotlinc -cp "$jar:$work/r.jar" -jvm-target 11 -d "$work/classes.jar" "${kt_sources[@]}"
  d8_inputs=("$work/classes.jar" "$work/r.jar")
  if [[ -n $stdlib ]]; then
    d8_inputs+=("$stdlib")
  fi
  "$tools/d8" --release --lib "$jar" --min-api "$api" --output "$work/dex" "${d8_inputs[@]}"
  cp "$work"/dex/classes*.dex "$work/apk/"

  if [[ -n $dex_cache_entry ]]; then
    mkdir -p "$dex_cache_dir"
    dex_cache_tmp=$(mktemp -d "$dex_cache_dir/.tmp.XXXXXX")
    cp "$work"/dex/classes*.dex "$dex_cache_tmp/"
    touch "$dex_cache_tmp/.ready"
    if [[ ! -e $dex_cache_entry ]]; then
      mv "$dex_cache_tmp" "$dex_cache_entry" 2>/dev/null || rm -rf "$dex_cache_tmp"
    else
      rm -rf "$dex_cache_tmp"
    fi
    python3 - "$dex_cache_dir" <<'PY'
import os, shutil, sys
cache_dir = sys.argv[1]
entries = []
for name in os.listdir(cache_dir):
    if name.startswith(".tmp."):
        continue
    path = os.path.join(cache_dir, name)
    if os.path.isdir(path):
        entries.append((os.path.getmtime(path), path))
entries.sort(reverse=True)
for _, old_path in entries[4:]:
    shutil.rmtree(old_path, ignore_errors=True)
PY
  fi
fi

(cd "$work/apk" && zip -qr "$work/raw.apk" classes*.dex lib)
"$tools/zipalign" -f -P 16 4 "$work/raw.apk" "$work/aligned.apk"

if [[ -n ${NAKOPASS_ANDROID_KEYSTORE:-} && -n ${NAKOPASS_ANDROID_KEYSTORE_PASSWORD:-} ]]; then
  keystore="$work/release.jks"
  printf '%s' "$NAKOPASS_ANDROID_KEYSTORE" | base64 -d > "$keystore"
  chmod 600 "$keystore"
  export NAKOPASS_ANDROID_KEY_PASSWORD="${NAKOPASS_ANDROID_KEY_PASSWORD:-$NAKOPASS_ANDROID_KEYSTORE_PASSWORD}"
  key_alias="${NAKOPASS_ANDROID_KEY_ALIAS:-nakopass}"
  "$tools/apksigner" sign \
    --ks "$keystore" \
    --ks-key-alias "$key_alias" \
    --ks-pass env:NAKOPASS_ANDROID_KEYSTORE_PASSWORD \
    --key-pass env:NAKOPASS_ANDROID_KEY_PASSWORD \
    --out "$out" \
    "$work/aligned.apk"
else
  preview=${XDG_STATE_HOME:-$HOME/.local/state}/nakopass/preview.jks
  if [[ ! -f $preview ]]; then
      mkdir -p "$(dirname "$preview")"
      (umask 077; keytool -genkeypair -keystore "$work/preview.jks" -alias preview -keyalg RSA -keysize 3072 -validity 3650 -dname 'CN=nakopass local preview' -storepass android -keypass android)
      mv -n "$work/preview.jks" "$preview"
  fi
  "$tools/apksigner" sign --ks "$preview" --ks-pass pass:android --out "$out" "$work/aligned.apk"
fi
"$tools/apksigner" verify "$out"
