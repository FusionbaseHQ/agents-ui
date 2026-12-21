#!/usr/bin/env bash
# Shared by the signed release and internal upload paths. Keep target
# selection independent of the host CPU when building Intel on Apple Silicon.
macos_bundle_paths() {
  local root="$1" output
  if [[ -n "${CARGO_TARGET_DIR:-}" && "$CARGO_TARGET_DIR" != /* ]]; then
    export CARGO_TARGET_DIR="$root/$CARGO_TARGET_DIR"
  fi
  output="${CARGO_TARGET_DIR:-$root/src-tauri/target}"
  case "${AGENTS_UI_MACOS_TARGET:-}" in
    "") BUNDLE_DIR="$output/release/bundle" ;;
    aarch64-apple-darwin|x86_64-apple-darwin)
      BUNDLE_DIR="$output/$AGENTS_UI_MACOS_TARGET/release/bundle" ;;
    *) echo "Unsupported macOS release target." >&2; return 1 ;;
  esac
}

select_macos_dmg() {
  local version="$1" name
  local images=( "$BUNDLE_DIR/dmg/Agents UI_${version}_"*.dmg )
  if [[ ${#images[@]} != 1 || ! -f "${images[0]}" || -L "${images[0]}" ]]; then
    echo "Expected one regular disk image for v$version in $BUNDLE_DIR/dmg" >&2
    return 1
  fi
  DMG="${images[0]}"
  name="${DMG##*/}"
  ARCH="${name#"Agents UI_${version}_"}"
  ARCH="${ARCH%.dmg}"
  case "${AGENTS_UI_MACOS_TARGET:-}:$ARCH" in
    :aarch64|:arm64|:x64|:x86_64|:universal) ;;
    aarch64-apple-darwin:aarch64|aarch64-apple-darwin:arm64) ;;
    x86_64-apple-darwin:x64|x86_64-apple-darwin:x86_64) ;;
    *) echo "Disk image architecture does not match the release target." >&2; return 1 ;;
  esac
}
