#!/usr/bin/env bash
# Local preview APK. Signing is deliberately separate from Nako's release keys.
set -euo pipefail
: "${ANDROID_HOME:?Set ANDROID_HOME to the SDK directory}"
ndk=${ANDROID_NDK_HOME:-$(ls -d "$ANDROID_HOME"/ndk/* | sort -V | tail -1)}
bin="$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin"
tools=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
jar="$ANDROID_HOME/platforms/android-36/android.jar"
stdlib=$(dirname "$(realpath "$(command -v kotlinc)")")/../lib/kotlin-stdlib.jar
case ${1:-arm64-v8a} in
    arm64-v8a) abi=arm64-v8a; target=aarch64-linux-android;;
    x86_64) abi=x86_64; target=x86_64-linux-android;;
    *) echo 'Expected arm64-v8a or x86_64' >&2; exit 2;;
esac
mkdir -p dist
out="$PWD/dist/nakopass-$abi.apk"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd clients
cc="$bin/${target}26-clang"
key=${target//-/_}
export "CC_$key=$cc" "AR_$key=$bin/llvm-ar" "CARGO_TARGET_${key^^}_LINKER=$cc"
cargo build --release --locked --target "$target"
rune=$(cargo metadata --locked --format-version 1 --filter-platform "$target" | python3 -c 'import json,sys,pathlib; print(next(pathlib.Path(p["manifest_path"]).parent for p in json.load(sys.stdin)["packages"] if p["name"]=="rune"))')
so="${CARGO_TARGET_DIR:-target}/$target/release/libnakopass.so"
python3 "$rune/../../scripts/check_android_so.py" --so "$so" --clang "$cc" --nm "$bin/llvm-nm" --readelf "$bin/llvm-readelf" --require-symbol JNI_OnLoad
mkdir -p "$work/res/drawable-nodpi" "$work/apk/lib/$abi"
cp ../extension/icons/icon-128.png "$work/res/drawable-nodpi/icon.png"
cp "$so" "$work/apk/lib/$abi/"
kotlinc -cp "$jar" -jvm-target 11 -d "$work/classes.jar" "$rune"/android/src/main/java/dev/rune/*.kt android/*.kt
"$tools/d8" --release --lib "$jar" --min-api 26 --output "$work/apk" "$work/classes.jar" "$stdlib"
"$tools/aapt2" compile --dir "$work/res" -o "$work/res.zip"
"$tools/aapt2" link -I "$jar" --manifest android/AndroidManifest.xml -o "$work/raw.apk" "$work/res.zip"
(cd "$work/apk" && zip -qr "$work/raw.apk" classes*.dex lib)
"$tools/zipalign" -f -P 16 4 "$work/raw.apk" "$work/aligned.apk"
preview=${XDG_STATE_HOME:-$HOME/.local/state}/nakopass/preview.jks
if [[ ! -f $preview ]]; then
    mkdir -p "$(dirname "$preview")"
    (umask 077; keytool -genkeypair -keystore "$work/preview.jks" -alias preview -keyalg RSA -keysize 3072 -validity 3650 -dname 'CN=nakopass local preview' -storepass android -keypass android)
    mv -n "$work/preview.jks" "$preview"
fi
"$tools/apksigner" sign --ks "$preview" --ks-pass pass:android --out "$out" "$work/aligned.apk"
"$tools/apksigner" verify "$out"
