# Sourced from clients/ by both package scripts. The caller reads $profile.
profile=release
compiler=cargo
cargo_flags=(--locked --target "$1")
if [[ ${NAKOPASS_DEV:-0} == 1 ]]; then
  if [[ -n ${NAKOPASS_ANDROID_KEYSTORE:-} || -n ${NAKOPASS_ANDROID_KEYSTORE_PASSWORD:-} ]]; then
    echo 'Refusing to use release signing credentials for a development build.' >&2
    exit 2
  fi
  profile=debug
  if command -v nako-cargo >/dev/null; then
    compiler=nako-cargo
  elif [[ -z ${CI:-} && -z ${RUSTC_WRAPPER+x} ]] && command -v kache >/dev/null; then
    export RUSTC_WRAPPER=kache
  fi
else
  cargo_flags+=(--release)
fi
if [[ ${CARGO_OFFLINE:-0} == 1 ]]; then
  cargo_flags+=(--offline)
fi
CARGO_TARGET_DIR="$target_dir" "$compiler" build "${cargo_flags[@]}"
