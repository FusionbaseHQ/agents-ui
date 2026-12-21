#!/bin/sh
# End-to-end test of the SSH file browser backend against a real sshd in
# Docker (tcsh login shell, noisy .bashrc, ssh://host:port target, scp, and
# recovery of a wedged shared connection via `docker pause`).
#
# Usage: scripts/ssh-e2e/run.sh [--media]  (needs Docker and a loopback port)
#
# Nothing touches your real ~/.ssh: the test runs with HOME pointed at a
# throwaway directory whose .ssh/config supplies the key and known_hosts.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/agents-ui-ssh-e2e.XXXXXX")
container=
image=

cleanup() {
  # Never take over, pause or delete a container from a different run.
  if [ -n "$container" ]; then
    docker rm -f "$container" >/dev/null 2>&1 || true
  fi
  if [ -n "$image" ]; then
    docker image rm "$image" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

mkdir -p "$work/home/.ssh" "$work/build"
ssh-keygen -q -t ed25519 -N "" -f "$work/home/.ssh/id_test"
cp "$here/Dockerfile" "$work/home/.ssh/id_test.pub" "$work/build/"

image=$(docker build -q "$work/build")
container=$(docker run -d -p 127.0.0.1::22 "$image")
port=$(docker port "$container" 22/tcp | sed -n 's/^127\.0\.0\.1://p')
case "$port" in ''|*[!0-9]*) echo "No private test port assigned" >&2; exit 1 ;; esac

attempt=0
until ssh-keyscan -p "$port" 127.0.0.1 >"$work/home/.ssh/known_hosts" 2>/dev/null \
  && [ -s "$work/home/.ssh/known_hosts" ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 30 ] || { echo "sshd did not come up" >&2; exit 1; }
  sleep 0.5
done

cat >"$work/home/.ssh/config" <<EOF
Host *
  IdentityFile "$work/home/.ssh/id_test"
  IdentitiesOnly yes
  UserKnownHostsFile "$work/home/.ssh/known_hosts"
EOF

cd "$repo/src-tauri"
# Keep the Docker CLI on the same engine when the test switches HOME.
DOCKER_CONFIG="${DOCKER_CONFIG:-$HOME/.docker}" \
RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}" \
CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" \
HOME="$work/home" \
AGENTS_UI_SSH_E2E_CONTAINER="$container" AGENTS_UI_SSH_E2E_PORT="$port" \
  cargo test --locked --bin agents-ui e2e_file_browser_against_real_sshd -- --ignored --nocapture

# Exercise the exact same native playback fixtures through the real SSH
# range reader. The test target can only be the ephemeral loopback sshd.
if [ "${1:-}" = --media ]; then
  cargo build --locked --bin agents-ui
  DOCKER_CONFIG="${DOCKER_CONFIG:-$HOME/.docker}" \
  HOME="$work/home" \
  AGENTS_UI_SSH_E2E_CONTAINER="$container" AGENTS_UI_SSH_E2E_PORT="$port" \
    node "$repo/scripts/test-native-media.mjs" --ssh
fi
