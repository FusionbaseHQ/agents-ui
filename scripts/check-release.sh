#!/usr/bin/env bash
# Local release preflight. Does not sign, publish, or load signing credentials.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

echo "> Checking frontend types and regression suites"
node_modules/.bin/tsc --noEmit
checks=()
for file in scripts/check-*.mjs; do
  # The packaged binary audit needs an app argument and runs on the DMG.
  [[ "$file" == scripts/check-macos-paths.mjs ]] || checks+=("$file")
done
node --test "${checks[@]}"

# Give tests a fresh profile without interfering with Cargo or rustup's own
# home. Use a runner so the alternate HOME only applies to the test process.
scratch="$(mktemp -d /tmp/agents-ui-preflight.XXXXXXXX)"
trap 'rm -rf "$scratch"' EXIT
runner="env HOME=$scratch XDG_CONFIG_HOME=$scratch XDG_DATA_HOME=$scratch"
if [[ "$(uname -s)" == Darwin ]]; then
  runner+=" AGENTS_TEST_MODEL_DIR=$scratch"
fi
host="$(rustc -vV | awk '/^host:/ { print $2 }')"
runner_name="CARGO_TARGET_$(echo "$host" | tr '[:lower:]-' '[:upper:]_')_RUNNER"
echo "> Testing the Rust backend on $host"
(
  cd src-tauri
  export "$runner_name=$runner"
  cargo test --locked --bin agents-ui -- --test-threads=3
  version="$(cargo run --quiet --locked --bin agents-ui -- --version)"
  expected="$(awk '/^## [0-9]/ { print $2; exit }' ../CHANGELOG.md)"
  if [[ -z "$expected" || "$version" != "Agents UI $expected" ]]; then
    echo "Missing release notes or unexpected application version ($version)" >&2
    exit 1
  fi
  echo "> $version"
)

if [[ "$(uname -s)" == Darwin ]]; then
  echo "> Checking the embedded macOS renderer"
  xcrun clang -fobjc-arc -fblocks -Wall -Wextra -Werror -mmacosx-version-min=11.0 \
    scripts/check-native-canvas.m -framework AppKit -framework Metal -framework QuartzCore \
    -framework WebKit -framework CoreText -framework CoreGraphics -framework ImageIO \
    -lz -o "$scratch/check-native-canvas"
  node -e 'require("esbuild").buildSync({
    entryPoints: ["scripts/model-rendering-test.mjs"], bundle: true, globalName: "ModelTest",
    tsconfigRaw: {}, target: "safari15", define: { "import.meta.url": "location.href" }
  })' > "$scratch/model-test.js"
  "$scratch/check-native-canvas" "$scratch"
fi
echo "Local preflight passed. SSH integration, signed DMG checks and hardware tests are separate."
