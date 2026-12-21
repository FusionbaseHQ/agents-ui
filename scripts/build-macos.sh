#!/usr/bin/env bash
# Build the desktop app without embedding the builder's home or checkout in
# Rust panic locations. Use Cargo's encoded form so paths can contain spaces.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
root="$(pwd -P)"

flags="${CARGO_ENCODED_RUSTFLAGS:-}"
if [[ -z "$flags" && -n "${RUSTFLAGS:-}" ]]; then
  read -r -a words <<< "$RUSTFLAGS"
  flags="$(IFS=$'\x1f'; echo "${words[*]}")"
fi

remap_build_path() {
  [[ -n "$1" && "$1" != / ]] || return 0
  flags+="${flags:+$'\x1f'}--remap-path-prefix=$1=$2"
}

# rustc uses the last matching prefix. Put the narrower paths last.
remap_build_path "${HOME:-}" /build-home
remap_build_path "${CARGO_HOME:-}" /cargo-home
remap_build_path "${RUSTUP_HOME:-}" /rustup-home
remap_build_path "$root" /src/agents-ui

# The separate agsh checkout has its own path remapping and build cache.
export AGENTS_UI_ORIGINAL_ENCODED_FLAGS="${CARGO_ENCODED_RUSTFLAGS:-}"
export CARGO_ENCODED_RUSTFLAGS="$flags"
# Keep the normal shell sync and type check. Stage only desktop assets and
# avoid passing dotenv files to the frontend compiler during packaging.
frontend='{"build":{"beforeBuildCommand":"bash scripts/sync-agsh.sh build && node_modules/.bin/tsc --noEmit && node scripts/build-frontend.mjs"}}'
exec npm run tauri build -- --config "$frontend" "$@"
