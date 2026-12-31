#!/usr/bin/env bash
# Pre-fetches Cargo dependencies once, then builds Chrome and Android packages in parallel.
# Usage: bash scripts/package-all.sh [abi ...] (defaults to: arm64-v8a)
set -euo pipefail

abis=("$@")
if [[ ${#abis[@]} -eq 0 ]]; then
  abis=(arm64-v8a)
fi

for abi in "${abis[@]}"; do
  case "$abi" in
    arm64-v8a|x86_64) ;;
    *) echo "Expected arm64-v8a or x86_64, got: $abi" >&2; exit 2 ;;
  esac
done

work=$(mktemp -d)
pids=()
cleanup() {
  local pid
  for pid in "${pids[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
  rm -rf "$work"
}
trap cleanup EXIT

(cd clients && cargo fetch --locked)

names=(chrome)
for abi in "${abis[@]}"; do
  names+=("android-$abi")
done

t_total=$SECONDS
for name in "${names[@]}"; do
  (
    t0=$SECONDS
    trap 'printf "%s\n" "$((SECONDS - t0))" > "$work/${name}.secs"' EXIT
    export CARGO_OFFLINE=1
    if [[ -n ${CARGO_TARGET_DIR:-} ]]; then
      export CARGO_TARGET_DIR="$CARGO_TARGET_DIR/$name"
    fi
    if [[ $name == chrome ]]; then
      bash scripts/package-chrome.sh
    else
      bash scripts/package-android.sh "${name#android-}"
    fi
  ) >"$work/${name}.log" 2>&1 &
  pids+=("$!")
done

failed=0
timings=()
for i in "${!names[@]}"; do
  name="${names[$i]}"
  pid="${pids[$i]}"
  if wait "$pid"; then
    rc=0
  else
    rc=$?
    failed=1
  fi
  secs=$(cat "$work/${name}.secs" 2>/dev/null || echo "?")
  if [[ $rc -eq 0 ]]; then
    timings+=("${name}=${secs}s")
  else
    timings+=("${name}=FAILED(${rc},${secs}s)")
  fi
done
pids=()

for name in "${names[@]}"; do
  echo "--- ${name} ---"
  cat "$work/${name}.log"
done
echo "Parallel build timings: ${timings[*]} (wall=$((SECONDS - t_total))s)"

exit "$failed"
