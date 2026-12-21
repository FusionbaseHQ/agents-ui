# Agents UI 0.14.0 macOS release checklist

Record the tested commit, macOS version, hardware, CPU architecture and results. An unchecked item needs evidence before public distribution. Rebuild and repeat affected checks after changing code, assets or sidecars.

## Build and verify

- [ ] Run `node scripts/audit-release-history.mjs v0.13.0` on the release branch. Review any flagged metadata locally. This checks authors, committers, messages and filenames across the outgoing history, including changes later reverted. Check the actual names and any public attribution manually.
- [ ] Review images and source changes separately. Run an offline secret scan with credential verification disabled. Check `git diff --check v0.13.0 HEAD` and require a clean working tree. Review the [changelog](../CHANGELOG.md) and [third-party notices](../THIRD_PARTY_NOTICES.md).
- [ ] Keep the desktop asset path relative to the Tauri project. An absolute `frontendDist` can expose the build directory in the executable even with compiler path remapping. Run `node scripts/check-macos-paths.mjs "$APP" aarch64` on the Apple Silicon bundle and use `x86_64` for Intel.
- [ ] Use the locked dependencies. Run `npm ci`, `bash scripts/check-release.sh` and `(cd src-tauri && cargo clippy --locked --bin agents-ui -- -D warnings)`. The local preflight tests TypeScript, JS, Rust, the compiled app version and a real macOS Metal view. It does not publish artifacts.
- [ ] Run `node scripts/test-native-media.mjs` locally and `bash scripts/ssh-e2e/run.sh --media` against a disposable SSH server. The SSH run includes the file browser and both asset viewers. Install Docker, FFmpeg and ffprobe on the test host. The player itself uses macOS frameworks.
- [ ] Run the separate [bulk paste and native benchmarks](native-canvas.md#verification) with an idle machine. Compare dropped bytes, duplicate events, slow frames and memory over time.
- [ ] Verify the source of each bundled tool. The 0.14.0 baseline uses agsh 0.3.0 at `0ae5a17`. The build hook can replace the checked-in binaries from a sibling checkout. Resolve any differences before signing.
- [ ] On Apple Silicon, use the native build for arm64 and set `AGENTS_UI_MACOS_TARGET=x86_64-apple-darwin` for the Intel build. Install the matching Rust target and Rosetta first. An explicit target gets a separate bundle directory under the Cargo output folder. Both release scripts honor `CARGO_TARGET_DIR`.
- [ ] Use `bash scripts/release-macos.sh` in a clean output directory for each advertised architecture with authorized Apple signing credentials. Require the exact version, executable sidecars with the expected CPU slices, no local build paths, a verified icon, valid signatures, accepted notarization, stapled tickets and Gatekeeper approval for both the app and disk image. Save the **final** DMG hashes after stapling.

## Test the signed download

- [ ] Test a quarantined download on each supported architecture. Install into Applications with a fresh macOS account. Verify About and `agents-ui --version` report 0.14.0. Open the bundled shells without command-line developer tools or system installs of the sidecars.
- [ ] Back up an isolated 0.13.0 profile and its recordings. Upgrade it with local, SSH, worktree and persistent sessions. Test Keychain permission granted, denied and retried, plus plaintext mode. A locked profile must remain intact. Check assets, environment settings, recordings, tabs and recent-session order after a second launch.
- [ ] In a separate disposable macOS account, check that `--clear-data` removes the test workspace, cache, recordings and server settings. Create a new project and note, reload the window, then relaunch without the flag. Both must survive. Never run this check against a real profile.
- [ ] Repeat the [0.13.0 functional smoke tests](RELEASE_0.13.0.md#test-the-exact-signed-dmg) for the existing tools, including interrupted SSH saves, Git worktrees, API and MCP events, temporary sessions and shell restoration.
- [ ] Simulate a terminal startup failure with local, SSH, persistent and worktree tabs. Confirm the unavailable tab survives autosave and relaunch with its project, recording reference and layout intact. Retry in a split and on the Canvas. Confirm a live shell never receives a duplicate command. Close a tab during retry and verify it stays closed.
- [ ] Open two projects with continuous output and switch them across regular, split and Canvas views. Check the first and last lines, cursor, scrollback, focus, selection, find and paste. Check local selection with Option-drag and ⌘C inside remote tmux and agent applications. Check an explicitly offered remote copy and a multiline paste. A switch must preserve the PTY and its output.
- [ ] Create and duplicate named layouts containing terminals, files, a pinned tree, notes, a browser and VNC. Link three generations, move and hide the parent, toggle **Hide linked**, unlink and remove the parent. Check child content and positions, independent notes and sidebar state across reload, project switching, resize, zoom, Fit All and Auto-Tile.
- [ ] Rename a folder with open and hidden dirty editors. Check save destinations and delete protection. Initiate quit with a hidden draft, cancel, save the draft, change a note and quit immediately. On launch check the saved file, note and selected layout. Repeat with a simulated save failure.
- [ ] Open a [video and an audio track](media-viewer.md) locally and over SSH. Verify audible synchronization, frame numbers, reverse scrubbing, time jumps in a held frame, replay and volume. Revisit a cached section and check that SSH reads stay flat. Move, overlap, expand and hide the player in Canvas. Check that menus cover the picture and hidden players pause.
- [ ] In a narrow player, edit an hour-long timecode and a seven-digit frame number. Expand with F, press Escape, then drag the timeline again. Both the picture and controls must return. On an unsupported file with a long name, check that **Retry** and **Open bytes** remain reachable.
- [ ] Open an animated GLB and a model with relative textures in the [3D Viewport](model-viewer.md) locally and over SSH. Verify shading, budget, joint selection and scrubbing. Capture a four-view sheet through MCP and confirm that the viewport keeps its camera and pose.
- [ ] Connect to a real Mac with two displays over Apple Screen Sharing and verify a single connection, automatic and manual splits, 1:1, Fit, precise remote pointer mapping, keyboard release and reconnection. Repeat over an SSH tunnel. Check password opt-in, rejected credentials and changing the target. No unsaved password should enter the profile.
- [ ] Switch from a remote desktop to a terminal while holding Shift. Confirm the remote key is released and background clipboard changes leave local text alone. Press ⌃⌥Esc and check the next key stays local. A rejected login must never produce a `vnc.connected` event.

## Monitor recovery and performance

- [ ] On a Mac connected to an external Retina display, move the window to the built-in screen and back. Check readable headers, first and last terminal rows, crisp glyphs and aligned VNC input at different zoom levels. Resize while a terminal streams text. No content should overlap the title bars.
- [ ] With output in both panes and a background tab, let the monitor sleep for at least 30 seconds. Repeat behind another app, minimized, after unplugging the display, after consecutive sleep cycles and after Mac sleep. Verify automatic repaint, keyboard input, recent output, intact scrollback and exactly one live session per terminal. Test the web fallback too.
- [ ] Investigate blank, stale or duplicated displays, lost work and dropped input before shipping. Record the time, display topology, **Workspace Performance** counters and relevant display-recovery events without terminal contents or credentials.

## Publish and recover

- [ ] With release authorization, tag the exact tested commit as `v0.14.0`, publish the signed DMGs, their SHA-256 sums, the matching source and release notes. Verify each downloaded checksum and the update path from 0.13.0.
- [ ] Retain the previous signed installer and the pre-upgrade backup. If rollback is needed, preserve the newer data separately and restore the backup before opening the older app. Older versions can discard new Canvas and VNC fields.
