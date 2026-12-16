# Agents UI 0.13.0 macOS release checklist

Keep the public release on hold until the candidate passes the checks below. Record the commit, macOS version, architecture and results for each build. Rebuild and repeat affected checks after any change.

**Scope.** Local worktrees support creation and attachment. Closing a tab preserves the checkout. Defer SSH worktrees, merge, removal, copying ignored files, iPhone key transfer and the orchestrator.

## Build a fresh candidate

- [ ] For 0.13.0, verify the local agsh checkout is clean and matches `v0.3.0` (`0ae5a17`). Confirm the build log names the expected checkout and revision and writes both Mac sidecars. Verify the bundled shell against the matching release binary after accounting for code signing.
- [ ] Review the outgoing commits, including author metadata, examples, screenshots and binaries. Run `bash scripts/build-macos.sh` for a local candidate. Run `node scripts/check-macos-paths.mjs "/path/to/Agents UI.app"` on the mounted image. The signed release script runs the same check before submitting the DMG.
- [ ] Start from a clean commit. Confirm version 0.13.0 across the build, app and release notes. Run the normal frontend type check, production build and fresh Rust suite, including Git and SSH integration tests. Record any skips.
- [ ] Run the source checks from the repository root.

```sh
node scripts/check-filesystem-input-policy.mjs
node scripts/check-jsx-text-escapes.mjs
node scripts/check-path-display-graphemes.mjs
node scripts/check-release-workflows.mjs
node scripts/check-display-recovery.mjs
```

- [ ] Build with `scripts/release-macos.sh` in a clean output directory per advertised architecture. Require one fresh DMG, signature, notarization, stapling and Gatekeeper checks. Record SHA-256 hashes for the DMG and bundled agsh, nu and zellij. The internal release script also uploads the build.

## Test the exact signed DMG

- [ ] Install on a clean Mac and upgrade a backed-up disposable 0.12.1 profile. Confirm About shows 0.13.0. Relaunch twice and compare projects, prompts, templates, recordings and sessions. Deny Keychain access, then retry. Locked templates must stay out of projects. Verify unreadable and newer profiles survive settings changes and quit byte-for-byte.
- [ ] Visit nine terminals across two workspaces. Check that recency replaces only the least recently used visible tab, that **…** reaches hidden terminals, and that output and late restores leave the order intact. Toggle with Ctrl+Tab, cycle while holding Ctrl, reverse with Shift and cancel with Esc or window blur. Verify the workspace, sidebar, file tree and keyboard focus follow only the committed choice. Close a terminal during preview. Relaunch and check that temporary entries are gone.
- [ ] Use test sessions to remove active and background shortcuts with **×**, middle-click and ⌘W with a bottom tab focused. Include SSH, persistent and busy temporary terminals. Empty the bar. Confirm each terminal remains in the sidebar, jobs keep running, and typing still reaches the same session. Check removed shortcuts stay out of **…** and return on sidebar selection. Check explicit sidebar close separately.
- [ ] Use ⌘T and Enter for a project shell, then open temporary terminals from a worktree and an SSH tab. Check `pwd`, remote home fallback and **On this Mac**. Switch workspaces, search and close a busy shell twice, cancelling once. Verify sleep and WebKit recovery keep the PTY alive. After quitting and relaunching, check that only project terminals return and that recents and the project file tree are unchanged.
- [ ] Paste literal backslashes and Unicode locally, over SSH and in persistent sessions. Split, resize, hide, reopen, sleep and wake under output. Verify shortcuts, quit confirmation and a single reattach. Record concurrently, interrupt a write and hit recording limits. Check REC clears, old files survive and replay excludes partial input.
- [ ] Edit the same filename in two linked checkouts. Verify tree, search, editor, watcher, API and restored tabs use the right copy. Confirm assets arrive before agent startup. Remove or switch a checkout externally. Launch must wait for successful revalidation.
- [ ] Test Linux SSH with and without inotifywait. Disconnect, reconnect and transfer a Unicode path with spaces. Type during delayed saves and verify dirty edits survive. Cut the connection during a save and verify the original remote file. Toggle API and MCP independently and check each event arrives once.
- [ ] On both Linux hosts, expand and collapse folders ten times, hide and show the window, then quit. Run `ps` on the host and confirm that no `sh -s` or `inotifywait` watch remains.
- [ ] In an agsh terminal, start an agent with a command long enough to wrap. In another, type an agent command without pressing Enter. Quit and relaunch. The first must run exactly as typed and the second must not run. Repeat the first with bash and zsh.
- [ ] In a zsh terminal with no `HISTFILE` in `.zshrc`, run a command, close the terminal and confirm it is in `~/.zsh_history`.
- [ ] In both local and SSH Files, leave a test file unsaved. With focus in the tree, use ⌘⇧G to open an accessible absolute path outside home. Check Tab completion, breadcrumbs, Up, Home, pins, recent locations and Quick Open. Save the original tab and verify the bytes at its original path. Confirm terminal `pwd` stays unchanged and a denied or cancelled request leaves the previous tree intact. Switch between local files, users and hosts to check pin isolation. Relaunch and verify the last location.
- [ ] Locally, open a temporary folder through a symlink and check that newly created files appear. Browse away from a project and a linked checkout, then use **Project folder** and **Worktree folder** to return. Verify that each remembers its own location and that **Open terminal here** outside the checkout starts a regular shell without copying project assets.
- [ ] Run two turns per enabled agent, stop during startup and verify final output. Check Antigravity resume after reload and failed tools. In Codex, select `gpt-6.3-atra`, check account access, resume a chat and confirm GPT-6.2 Sol remains the default for new profiles. Scroll up during a reply, then stop and immediately send another prompt.
- [ ] Cycle three attention requests. Hide the window before an agent stops for approval, and repeat with the window fully covered. Verify that the banner and Notification Center show the Agents UI icon and omit private text. Switch to the waiting terminal and away again without typing. It must stay in the queue. Click to return to the correct session. Test denied notifications and clicks after tab closure.
- [ ] Verify the header has one inbox button for the queue. Check its count and empty state. Open Activity Center via ⌘K and verify that running tasks, retry actions and automatic permission prompts still work.
- [ ] Use the candidate for one workday. Compare typing and tab switching with 0.12.1 while background terminals produce output. Follow a growing file locally and over slow SSH. Hide the window, reopen it and confirm the latest lines appear.

## Monitor sleep is a release blocker

The original black-window fix was [58d71bc](https://github.com/FusionbaseHQ/agents-ui/commit/58d71bcc877116724b6b8d1197582a35c8bcc2b7). The Mac could stay awake while the monitor powered down, leaving a live app with a blank WebKit surface. [b6584d4](https://github.com/FusionbaseHQ/agents-ui/commit/b6584d499293128a4a7167012527e92eea146fcb) and [5204ba0](https://github.com/FusionbaseHQ/agents-ui/commit/5204ba0beb8888ca7752faad2d0d110f04de17cc) added native screen notifications, recovery after display changes and terminal reattachment. Keep the native repair independent of JavaScript. Keep the CoreGraphics fallback and the ability to write buffered text before xterm has a visible renderer.

Run on the signed candidate and record Mac model, macOS version, display connection, scaling, cycle count and result. The automated checks simulate events and cannot verify pixels.

- [ ] With an external display, keep the Mac awake. Open a split with an idle prompt and a running counter. Keep another terminal in a background tab. Note a marker and shell PID in each. Let only the monitor sleep for at least 30 seconds. Wake it without resizing, switching tabs or typing into a terminal. Repeat five times, including once with all terminals idle.
- [ ] Repeat with the app behind another window, then minimized. Bring it forward after wake. Test disconnecting and reconnecting the external display, two close sleep/wake cycles, and full Mac sleep separately.
- [ ] Require both panes to repaint automatically once visible. Reveal the background tab and verify scrollback, input and fresh output. Original shells must remain attached once. A blank window, stale terminal, duplicate launch, or the need to resize, use **Recover display** in the tray or restart blocks release.

If a cycle fails, note whether the sidebar and menus still painted. Capture the time and any available `[display-recovery]` events for that cycle. Check for the native wake signal, visibility restoration, renderer acknowledgement and PTY reattachment. Acknowledgement alone only confirms that JavaScript received the event.

## Publish and recover

- [ ] Block on lost work, unintended execution, wrong-directory writes or private previews. Disable any optional feature that fails its checks. Tag the tested commit and publish the exact verified DMGs and checksums. Check download links and update detection from both versions.
- [ ] Monitor reports for 24–48 hours. If a serious regression appears, withdraw the affected download, restore the previous known-good latest release and post recovery guidance. Preserve profiles and test downgrade on a copy. Publish fixes as 0.13.1 with a new tag.
