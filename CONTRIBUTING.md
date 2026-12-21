# Contributing to Agents UI

Thanks for your interest in contributing!

By participating, you agree to follow our `CODE_OF_CONDUCT.md`.

## Ways to contribute

- File bug reports and feature requests (use the issue templates).
- Improve docs (README, troubleshooting, screenshots).
- Submit code changes (bugfixes, UX improvements, new features).

## Development setup

### Prerequisites

- Node.js 22.16 or later recommended
- Rust toolchain via rustup (tested with Rust 1.92)
- Tauri prerequisites for your OS (macOS required today)

### Install & run

```bash
npm ci
npm run tauri dev
```

### Build

```bash
bash scripts/build-macos.sh
```

The desktop build copies only the icons and fonts listed in `desktopAssets` in `scripts/build-frontend.mjs`. When adding one, update the list and commit the asset together. Keep local screenshots out of the bundle.

### Local release checks

From the repository root, run `bash scripts/check-release.sh` for TypeScript, frontend tests, Rust tests, the compiled version and the embedded macOS renderer. Run `node scripts/test-native-media.mjs` to check playback and `bash scripts/ssh-e2e/run.sh --media` to include remote streaming. The [release checklist](docs/RELEASE_0.14.0.md) covers prerequisites, privacy review and hardware tests.

### Rust checks (backend)

```bash
cd src-tauri
cargo test --locked --bin agents-ui
cargo clippy --locked --bin agents-ui -- -D warnings
```

## Project guidelines

- Keep PRs focused and easy to review.
- Prefer small, incremental changes over large refactors.
- Add/update docs when behavior changes.
- Don’t include secrets in issues/PRs/logs (recordings and env configs can contain credentials).

## Submitting a PR

1. Fork the repo and create a feature branch.
2. Make your change and ensure it builds locally.
3. Open a PR using the template and include:
   - what changed,
   - how you tested it,
   - screenshots/GIFs for UI changes.

## Reporting security issues

Please do not open a public issue for security-sensitive reports. See `SECURITY.md`.

