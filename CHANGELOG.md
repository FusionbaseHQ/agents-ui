# Changelog

All notable changes to this project will be documented in this file.

This project aims to follow Semantic Versioning.

## 0.14.0

- **Project Canvas** brings terminals, remote displays, files, pinned folders, browser previews and notes into named layouts. Pan, zoom, tile, link or hide windows. Switching views keeps running sessions attached.
- **Remote desktops** can split a wide VNC framebuffer into independently movable displays over one connection. Use automatic detection or choose a display count, then fit, maximize or hide each screen.
- **[Media Player](docs/media-viewer.md)** plays video and audio natively on macOS. Open local or SSH files in the editor or on the Canvas, scrub through cached frames, step in either direction and send a decoded frame to an agent.
- **[3D Viewport](docs/model-viewer.md)** opens local and SSH models in editor tabs and Canvas windows. Inspect geometry, materials and rigs, play glTF clips and send four views with asset statistics to an agent using `render_model_sheet`.
- **Terminal readability** improves across session, split and Canvas views. Canvas terminals can scale text as the window grows or reflow into additional columns. Use Shift-drag or Option-drag for a local selection inside remote mouse-driven applications, then press ⌘C.
- **Rendering and responsiveness** improve with the embedded Metal renderer on supported Macs, Rust processing for terminal output and workspace updates, and less work when switching projects. Workspace performance diagnostics help identify slow frames and switches.
- **File safety** improves when renaming a file or folder in the explorer. Canvas windows and unsaved drafts follow the new path across saved views. Deleting a file with unsaved edits requires resolving those edits first.
- **Quitting** waits for pending workspace saves and warns about unsaved editors, including files in hidden layouts. Save edited files before quitting to keep their contents.
- **Recovery** pauses automatic saves if the saved workspace cannot be read or unlocked. Retry Keychain access without overwriting the existing workspace. An explicit `--clear-data` reset runs only once per launch.
- **Terminal restore** keeps unavailable tabs in their saved positions. Use **Retry** to reconnect after a launch failure. A running terminal can reattach without receiving its startup command twice.
- **VNC logins** show the storage mode before you opt in to saving a password. New connections wait for successful authentication before saving it. Changing the destination or account clears the previous credential selection.
- **Remote input** releases held keys when switching panes. Only the focused, writable desktop can update the local clipboard. API connection events now follow actual connection state.
- **Small screens** get compact display identifiers, controls that adapt to narrow windows and dialogs centered across the app.
- **Reliability** fixes include terminal content overlapping window headers, stale display surfaces, interrupted SSH file operations and incorrect update notices. The update dialog now uses the same GitHub release source as the background check.

## 0.13.0

- **Bundled shell** — Both Mac architectures include [agsh 0.3.0](https://github.com/FusionbaseHQ/agsh/releases/tag/v0.3.0).
- **Recent terminals** — Switch across projects and workspaces from the bottom bar. Tabs keep their positions. Click × or middle-click a bottom tab to remove the shortcut while keeping the terminal running. Tap Ctrl+Tab to return to the last terminal, or hold Ctrl to preview the others. Release Ctrl to switch or press Esc to cancel.
- **Temporary terminals** — Press ⌘T to open a fresh shell in the current folder, on the current SSH host or in your local home directory. Temporary terminals stay outside projects and disappear when closed or when the app quits.
- **Local and SSH file navigation** — Open folders from the path bar with ⌘⇧G, complete paths with Tab and jump to a parent, home or the terminal’s current directory. Local pins and recent folders stay separate from each SSH host and user. Quick Open follows the tree, and editor tabs keep their original files.
- **Local Git worktrees** — Start a shell or agent in a new or existing linked checkout from a local project's **+** menu. The file tree, editor and Quick Open follow the checkout. Closing the tab keeps the checkout and its branch. Manage merges and removal in Git.
- **Attention queue** — Jump between sessions waiting for input, errors and completed tasks. Alerts also arrive while the window is hidden. They keep command text, project names and terminal output inside the app.
- **Codex chat** — Choose GPT-6.3 Atra (`gpt-6.3-atra`) in the Agent Panel. GPT-6.2 Sol remains the default. Model availability depends on your Codex setup.
- **Agent Panel** — Scroll up to read earlier messages while a reply streams. Stopping a reply keeps the text already received. A failed follow-up now shows its error even after an earlier successful response.
- **Google Antigravity** — Launch `agy` from the session picker and quick-start shortcuts. Agent Panel conversations retain their ID across batched replies and show failed tools.
- **Terminal and file reliability** — Literal pasted backslashes survive terminal writes. Saving a file keeps newer edits marked as unsaved. If the connection drops during an SSH save, the original file stays intact. Local and SSH file watchers refresh the tree in the background.
- **Restored sessions** — Long agent commands are restored exactly after a relaunch. A command you typed but never submitted no longer runs.
- **zsh history** — zsh terminals use your own history file instead of a temporary one.
- **Responsiveness** — Visible terminals get priority while busy background tabs share rendering time. Switching tabs on the same host reuses the system monitor. Live logs keep updating during continuous writes and avoid overlapping SSH reads.
- **Recordings** — Starting a recording preserves existing files. A recording stops with a visible error on a write failure or when it reaches a size, event or input limit. Remove unwanted recordings manually.
- **Saved data** — Keychain mode encrypts asset templates as well as environment values and recording inputs. Saving pauses if the stored profile cannot be read. Unlock protected items from Activity before applying them.
- **Automation** — MCP receives live terminal output even when the Unix socket API is disabled. Stopping an Agent Panel request also cancels a pending launch.

## 0.12.1

- **⌘W no longer closes the window** (macOS). It closes what has focus: the active session, or the file viewer's tab (including browser tabs) when the file viewer has focus. In a text field or with a dialog open it does nothing. Closing the window moved to **⇧⌘W**, like Terminal.app.
- **Closing the window keeps your sessions running** (macOS): the red close button and ⇧⌘W hide the window, and the Dock icon or the tray's **Open Agents UI** brings it back. Quit with ⌘Q.
- **Quitting asks first** when it would end running sessions (⌘Q, the tray's Quit, and closing the window on Windows/Linux). Persistent terminals keep running as before.

## 0.12.0

- **Clickable links in terminals**: URLs printed in a terminal (including ones coding agents wrap across lines) are underlined on hover. **⌘-click** opens them in the app's browser tab, **⌘⇧-click** in your default browser. Explicit terminal hyperlinks (OSC 8) work the same way.
- **Project preview URL**: give a project its app's address (e.g. its dev server) in Project settings, or with **Set preview URL…** in the project's right-click menu, and an **Open in Browser** button appears in the toolbar. Click opens it in the app's browser tab, **⇧-click** in your default browser. Agents can set it with the MCP `create_project` / `update_project` tools.
- Browser tabs in the file viewer now survive switching projects: they reopen at their last page when you come back (for the current app session). **Open in Browser** switches to an already open tab for the preview instead of opening another one.
- Fixed Project settings opened from the sidebar for a project other than the active one saving the changes to the active project.
- Fixed the MCP `update_project` tool returning the project's previous values instead of the updated ones.
- **Drag & drop files into terminals**: dropping files onto a terminal now types their paths, like Terminal.app and iTerm2, so dragging a screenshot into Claude Code attaches it. In SSH sessions the files are uploaded to the server first (`~/.cache/agents-ui/drops`, cleaned up after 7 days) and the remote paths are inserted.
- Fixed uploads to SSH hosts (dragging files into the remote file tree) creating wrongly named files when the name contained spaces or special characters.
- **SSH file browser reliability**: the remote file tree and viewer no longer intermittently show nothing.
  - Fixed a race that could leave the remote tree blank after connecting; failures now show in the tree with a **Retry** button and retry automatically on reconnect.
  - Remote paths like `~` and `~/project` are expanded on the server (they were previously misread as `/` and `/project`).
  - Unreadable or missing folders now say "permission denied" / "folder not found" instead of looking empty; files deleted mid-listing no longer fail the whole folder.
  - Works with remote login shells that print output (e.g. a `.bashrc` echo) and with csh/tcsh login shells.
  - Recovers the shared SSH connection after sleep, network changes, or a reconnect; opening folders and files is prioritized over background refreshes.
  - Sessions started as `ssh -p <port> host` or `ssh host <command>` now browse the right server and port.
  - Clearer messages for SSH authentication and host-key problems.

## 0.11.0

- **Bundled agsh 0.2.0** (session journaling/resume, `agshd` PTY broker, hardened release gates) and automatic sidecar sync from the local checkout on dev/build.
- **UI/UX overhaul (phase 1)**:
  - **Welcome pane**: projects with no sessions (including first run) now show action cards — New terminal, Terminal with shell…, first agent quick-start, Connect SSH — plus the key shortcuts, instead of a blank area. All empty states across the app gained hints and call-to-action buttons.
  - **Unified Settings** (gear button): Appearance with a hover-to-preview theme grid, Terminal with a new **app-global default shell** (precedence: per-terminal pick > project default > app default > bundled agsh), Power, Keyboard cheat sheet, and Storage & updates.
  - **Toasts**: transient events (shell fallback, recording start/stop, notices, errors) now appear as bottom-right toasts; the ActivityCenter remains the persistent log.
  - **Session tab strip**: the bar under the terminal is now the active project's sessions in stable order, always visible; tabs close their session (× or middle-click).
  - **Status bar**: new bottom bar with the session's shell (click to open a terminal with a different shell), cwd, SSH state, REC (moved from the topbar), keep-awake, update-available, and app version.
  - **Keyboard**: one declarative keymap drives all shortcuts and a new cheat sheet on **⌘/**; modifier matching is now exact per combo.
  - **⌘K**: palette now also reaches Settings, Keyboard Shortcuts, Terminal with Shell…, New Project, Persistent Terminals, Agent Shortcuts, Check for Updates, Toggle Agent Panel.
  - **Consistency/internal**: new shared UI primitives (Modal/Menu/Toast/EmptyState/Badge); every dialog in the app and the sidebar's four bespoke portal menus migrated onto them (keyboard navigation + focus traps everywhere); the two one-off delete confirms consolidated into the shared confirm dialog.
  - **Unified new session (⌘T)**: one keyboard-first list — Terminal with the default shell, Terminal with shell…, agent quick-starts, SSH connection, custom command — replacing four separate entry points.
  - **Session timeline**: new SlidePanel tab (**⌘⇧E**) showing every command run in the active terminal with exit status, duration (live while running), and start time; click jumps the terminal to that command, hover offers Copy output. Powered by OSC 133 shell integration, now emitted by all bundled/managed shells (agsh, Nushell, zsh, bash).
  - Inline color affordance on sidebar session rows (hover wand → color picker).
  - **Automatic update notifications**: the app quietly checks the GitHub latest release shortly after launch and every 6 hours; a new version raises a one-time toast (View → Updates dialog) and lights the status-bar "Update available" chip. No infrastructure beyond publishing a GitHub release with a version tag; offline/rate-limit failures stay silent.

- **Bring your own shell**: terminals can now launch with one of your own installed shells (zsh, bash, fish, …) instead of the bundled Nushell. Set a per-project **Default shell** in Project settings (default stays Bundled Nushell), and use the new **Terminal with shell…** menu item to open a one-off terminal with any detected shell. Shell detection is multi-source (`/etc/shells`, `$SHELL`, `PATH`, well-known locations) and never blocks a launch — if a chosen shell goes missing the session falls back to the default with a toast.
- **Bundled agsh, now the default shell**: the app ships [agsh](https://github.com/FusionbaseHQ/agsh) as a second bundled shell and makes it the default for new terminals (projects with no explicit default shell now open agsh; bundled Nushell remains available as an option). The picker recommends agsh, Nushell, and your login shell — with bundled shells marked by a **Bundled** badge — and lists all other installed shells below; the project **Default shell** select groups bundled and installed shells separately.

## 0.10.0

- Introduce **Workspaces** as a top-level tier: organization is now **Workspaces → Projects → Sessions**. Group projects into a workspace and switch workspaces from the sidebar header, with optional custom workspace icons.
- Overhaul the sidebar into a single tree: every project in the active workspace shows as a collapsible group with its sessions nested inline (replacing the one-project-at-a-time view).
- Add keyboard quick-switch: type in the sidebar search, then `↑`/`↓`/`Enter` to jump to any project or session.
- Add a per-project **+** menu to start a Terminal, agent (Claude/Codex), or SSH session in that project. On SSH projects, Claude/Codex now start **on the remote host** in the project's root directory instead of locally.
- Distinguish SSH sessions from local ones with a dedicated remote icon; fix per-session colors so they show in every state; restore pinned and disconnected indicators.
- Clean up the sidebar typography and layout (calmer weights, no boxes/dividers, stable-width search), add a `Collapse/Expand all` action, and add a per-workspace delete flow that lets you move or remove the workspace's projects.
- Allow `data:`/`blob:` images in the CSP (workspace icons; also unblocks existing data-URL images for production builds).

## 0.5.0

- Add split views (saved 2-pane terminal layouts) with sidebar grouping and full-layout switching.
- Add in-terminal find (`Cmd/Ctrl+F`) with synced search across split panes.
- Make `Cmd/Ctrl+F` context-aware: Monaco find when editor is focused, terminal find otherwise.
- Improve sidebar UX: scrollable sessions list, split view members inherit session colors.
- Theme overhaul: neutral dark gray surfaces with gold/yellow accents.

## 0.3.0

- Add per-project file tree + Monaco editor, including better tab manageability and close affordances.
- Add remote SSH file tree + editor.
- Add SSH file download + drag-and-drop support, including Finder drag & drop for local/SSH files.
- Add file tree context menu, “open terminal here”, and persistent file tree state per SSH workspace.
- Add project reordering and a resizable Projects sidebar.
- Improve terminal types + persistent terminal management.
- Improve terminal renderer stability and error handling; stabilize PTY lifecycle, resize, and workspace persistence.
- Improve tray menu (recent sessions, agent count behavior, clear count when idle).
- Relicense under AGPL-3.0 and add LICENSE file.
- Improve README copy.

## 0.2.2

- Add a VS Code button to the top bar.
- Fix PATH issues when the app is launched from Finder/Dock.
- Fix VS Code button reliability when the app is launched from Finder.

## 0.2.0

- Add VS Code integration.
- Fix embedded Nushell PATH and improve session UX.
- Update docs demo video/GIF.
- Fix Tauri bundle version.

## 0.1.1

- Harmonize project creation button with sessions (+).
- Import login shell PATH for bundled Nushell sessions on macOS.

## 0.1.0

- Initial open source release.
- Multi-session terminal UI with agent session shortcuts.
- Session recording + replay.
- Project organization, prompts, and asset templates.
- Optional macOS Keychain-backed encryption for environments and recording inputs.
