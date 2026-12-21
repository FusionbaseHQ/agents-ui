<p align="center">
  <img src="src-tauri/icons/agents-ui-logo.svg" alt="Agents UI Logo" width="128" height="128">
</p>

<h1 align="center">Agents UI</h1>

<p align="center">
  <strong>Native desktop workspace for AI coding agents, terminals, and files</strong>
</p>

<p align="center">
  <a href="#demo">Demo</a> •
  <a href="#features">Features</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#usage">Usage</a> •
  <a href="#development">Development</a> •
  <a href="#security--privacy">Security &amp; Privacy</a> •
  <a href="#faq">FAQ</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-AGPL%203.0-blue.svg" alt="License">
  <img src="https://img.shields.io/badge/platform-macOS-lightgrey.svg" alt="Platform">
  <img src="https://img.shields.io/badge/version-0.14.0-green.svg" alt="Version">
  <img src="https://img.shields.io/badge/tauri-v2-orange.svg" alt="Tauri">
</p>

---

<p align="center">
  <strong>The terminal that runs AI agents</strong>
</p>

<p align="center">
  A native desktop terminal for running AI coding agents alongside regular shells — with persistent zellij sessions, an SSH host picker, recording &amp; replay, and project organization.
</p>

<p align="center">
  <a href="https://github.com/FusionbaseHQ/agents-ui/releases/latest">
    <img src="https://img.shields.io/badge/Download-latest%20(macOS)-brightgreen" alt="Download the latest macOS release">
  </a>
</p>

## Demo

![Agents UI demo](docs/agents-ui-demo.png)

## Highlights

- Real PTY sessions
- Persistent zellij sessions
- Split views (saved terminal layouts)
- [Project Canvas](#project-canvas) with linked windows and named layouts
- [VNC remote desktops](#remote-desktops) with independent windows for multiple displays
- SSH host picker (and port forwards)
- SSH-based projects with remote session creation
- **Workspaces → Projects → Sessions** organization with a keyboard quick-switch sidebar
- Prompts & assets
- Recording & replay
- Local + SSH file explorer + Monaco editor
- [Native media playback](docs/media-viewer.md), [3D asset inspection](docs/model-viewer.md), documents, images and embedded browser tabs
- Context-aware `Cmd/Ctrl+F`: terminal find vs editor find
- Drag & drop file transfers: **Finder ↔ local ↔ SSH**
- 11 built-in themes (Dawn, Sepia, Ember, Slate, Midnight, Cobalt, Neon, Forest, Matrix, Synthwave, Quantum)
- Shell integration with command markers (OSC 133)
- MCP server (loopback HTTP) + JSON-RPC API (Unix socket) for full programmatic control (Python SDK)

## Features

### Terminals & Sessions

Press **⌘T** then **Enter** for a project terminal. Press **↓** before Enter for a **temporary terminal** in the current folder. On SSH this starts a fresh shell on the same host, using the last reported remote folder, the configured start folder or remote home. Choose **On this Mac** for a local shell in `~`. At local home the two local choices collapse into one.

Temporary terminals appear above Projects in every workspace. They close with **⌘W**, shell exit or app quit. Agents UI excludes them from saved sessions, recording and saved history. They appear in the bottom bar while open. Commands still affect files and your shell can still save history.

- Multiple concurrent sessions (shells and agent CLIs)
- Real embedded terminals powered by xterm.js + PTY backend
- Session persistence across app restarts (optional)
- Split views: saved 2-pane layouts per project (switch via sidebar)
- In-terminal find (`Cmd+F` on macOS, `Ctrl+Shift+F` on Windows/Linux), synced across split panes
- Working directory tracking and session status (exit codes, closed state)
- Shell integration via OSC 133 markers (command start/end indicators, exit code dots, and Timeline panel)
- Session recording and replay. Recording stops at 32 MiB, 100,000 input events or a line exceeding 16 KiB. Incomplete lines are discarded. Older recordings stay on disk until you delete them.

#### Copy from tmux and remote agents

In an SSH session, hold **Option** while dragging over visible output, then press **⌘C** to copy it on your Mac. On Windows or Linux, use **Shift-drag** and **Ctrl+Shift+C**. Ordinary mouse gestures still reach the remote application. **Ctrl+C** still interrupts the foreground command.

For selections spanning tmux history, use tmux copy mode. When tmux or a coding agent sends the selection to the focused terminal via OSC 52, press **⌘C** or click **Copy** on the temporary preview. The app ignores clipboard read requests. If the server keeps the selection in its own buffer, use the local drag shortcut for visible text. **⌘V** pastes through the terminal's existing bracketed paste support.

### Multi-Agent Support
- Quick-start shortcuts for **Claude Code**, **Codex**, and **Google Antigravity (`agy`)** (and configurable shortcuts for other agents)
- Activity indicators show when agents are working
- The inbox in the header shows the number of sessions waiting for input, reporting errors or finished. Click it to open the attention queue or use **⌘⇧J** to cycle through sessions. macOS alerts use generic text. Click one to return to its session.
- Press **⌘K** and choose **Open Activity Center** for running tasks, session status and recovery actions.
- Automatic agent detection with branded icons
- Built-in MCP server **and JSON-RPC API** for full programmatic control: terminal sessions & I/O, projects, prompts, files (local + SSH), the embedded browser & file viewer, screenshots, themes (`get_theme`/`set_theme`), and live shell state (screen, scrollback, command history via OSC 133)
- [Python SDK](https://github.com/FusionbaseHQ/agents-ui-python-sdk) for steering the entire application programmatically (async + sync clients across all API namespaces)

### Workspaces, Projects & Sessions

The bottom bar shows up to eight recently used terminals across all projects and workspaces. Tabs keep their positions as you switch. When the bar fills up, the next terminal takes the least recently used slot. Choose **…** for more recent terminals. Drag in the sidebar to reorder a project’s sessions.

Click **×** or middle-click a bottom tab to remove its shortcut. The terminal stays open, and running work continues. Select it in the sidebar to bring the shortcut back. To end a terminal, use **×** in the sidebar or press **⌘W** with the terminal focused.

Tap **Ctrl+Tab** to switch back to the last terminal. Hold **Ctrl** and press **Tab** to preview more, or **Shift+Tab** to go backwards. Release **Ctrl** to switch, or press **Esc** to cancel. Background output leaves the order unchanged.

- Three-level organization — **Workspaces → Projects → Sessions** — in a clean sidebar tree. Group related projects into a workspace and switch workspaces from the sidebar header (with an optional custom workspace icon).
- Every project in the active workspace shows as a collapsible group with its sessions nested inline; projects carry a base path (local or SSH) and an environment set.
- Keyboard quick-switch: type in the sidebar search, then `↑`/`↓`/`Enter` to jump to any project or session.
- Per-project **+** menu to start a Terminal, agent (Claude/Codex/Antigravity), or SSH session in that project — on an SSH project, agents start on the remote host in the project's root directory.
- In a local Git project, choose **+ → New in Git worktree…** to create or attach a linked checkout. The file tree, editor and Quick Open follow that checkout. Closing the tab leaves its files and branch intact. Use Git for merging and removal. If a saved checkout is missing or on a different branch, restore it and choose **Reconnect** to open a shell.
- Drag to reorder, per-session colors/symbols, pinning, and `Collapse/Expand all`.
- Per-project environments (env vars), optionally encrypted at rest on macOS.
- Resizable editor layout (terminals + file tree + editor + slide panels).

### Project Canvas

Choose **… → Canvas** on a project or **Canvas View** in the workspace. Use **+** or right-click the background to add a terminal, remote desktop, file tree, browser or Markdown note. In Files, **Open in Canvas** opens the selected file in an editor. Pin a folder to give it its own tree.

- Use the layout name to create, duplicate, rename or switch views. **Windows** brings hidden items back. Sessions stay attached when you hide them or switch layouts.
- Drag or scroll on the background to pan. Hold **⌘** while scrolling to zoom around the pointer. **Fit All** frames the visible windows and **Auto-Tile** rearranges them. Resizing the app preserves their positions.
- Drag a link handle onto a parent, or hold **Shift** while dragging a window near an edge to dock it. Move a parent to bring its companions along, or hold **Option** to move it alone. **Hide linked** keeps the parent visible.
- In a terminal, **Scale** adjusts text as the window grows. **Reflow** adds columns instead. Press **⌘+**, **⌘−** or **⌘0** to adjust or reset text size.

On supported Macs, Metal renders terminals and fitted remote displays in the main window. Open **Workspace Performance** in the command palette to [measure switching and rendering](docs/native-canvas.md).

### Remote desktops

Press **⌘K** and choose **Connect VNC / Remote Desktop…**. Select a direct connection or an SSH tunnel, then enter the host and port. For a Mac that combines two 4K displays in one 7680 × 2160 desktop, automatic splitting gives each screen a separate window over the same connection. Override the display count if needed.

Use **Fit** for the whole display or **1:1** for individual pixels. Hold **Option** and scroll to pan at 1:1. Press **⌃⌥Esc** to release the remote keyboard.

Remote clipboard text can update your Mac clipboard while the viewer has keyboard focus and accepts input. To send text the other way, choose **Keyboard and clipboard → Send clipboard text**. View-only sessions do not synchronize clipboard text.

The JSON-RPC API and MCP tools can open, inspect and control VNC sessions. A connection request returns a session ID while the login is in progress. Wait for `vnc.connected` or check `vnc.status` before sending input. Coordinates refer to the full framebuffer across all displays. The API can capture the desktop even when input is disabled.

### Files Workspace (Local + SSH)
- File explorer with a fast, scrollable tree view
- Open folders in Finder / VS Code (local)
- Rename/delete files and folders (local + SSH)
- Upload/download via SSH (SCP-based)
- Drag & drop:
  - Finder → local/SSH folder to copy/upload
  - SSH/local → Finder (SSH items are downloaded to a temp file for the drag)

### Code Editor (Monaco)
- Multi-tab editor with syntax highlighting for common languages
- Save with `Cmd/Ctrl+S`, close tabs with `Cmd/Ctrl+W`
- Works with both local and SSH-backed files
- `Cmd/Ctrl+F` uses Monaco find when the editor is focused (terminal find otherwise)

### File Viewers
- Non-code files open automatically in rich viewers (or pick one via the "view as" switcher):
  - **PDF** — streaming, virtualized rendering with text selection, find-in-page, and an outline sidebar
  - **Images** — zoom / pan / fit
  - **[Media Player](docs/media-viewer.md)** — play local or SSH video and audio in editor tabs and Canvas windows. Scrub in either direction, step through video frames and capture a frame for an agent.
  - **[3D Viewport](docs/model-viewer.md)** — orbit GLB, glTF, OBJ, STL, PLY, FBX and OFF models in editor tabs or on the Project Canvas. Inspect geometry and textures, play glTF clips and share four views through the `render_model_sheet` MCP tool.
  - **CSV** tables and **JSON** collapsible tree
  - **Markdown** rendered preview
  - **Hex / byte** viewer with a data inspector for binary files
- Video and audio use on-demand range reads and a shared in-memory cache. Codec support depends on macOS. Large models can require the complete asset and its textures.
- Click the player or 3D viewport to focus it. Press **⌘/** to see its keyboard shortcuts.

### Embedded Browser
- Native child-WKWebView browser tabs for previewing local servers / HTML output
- Navigation controls plus screenshot capture via the API/MCP

### Command Palette
- Quick access with `Cmd+K` / `Ctrl+K`
- Fuzzy search across prompts, recordings, and sessions
- Keyboard-driven workflow

### Prompts & Templates
- Create and save reusable prompts
- Pin up to 5 prompts for quick access (`Cmd+1-5`)
- Paste or send-with-enter modes
- Asset templates for one-click file creation

### Themes
- 11 built-in themes: **Dawn** (light), **Sepia** (warm light), **Ember** (warm dark), **Slate** (cool dark), **Midnight** (deep dark), **Cobalt** (blue dark), **Neon** (cyberpunk), **Forest** (green dark), **Matrix** (green terminal), **Synthwave** (retro neon), **Quantum** (teal dark)
- Switchable via settings menu or programmatically via MCP/API
- Each theme provides coordinated colors for the UI, terminal, editor, and search decorations

### SSH (Remote Sessions + Port Forwards)
- Host picker backed by `~/.ssh/config`
- SSH-based projects with automatic remote session creation
- Port forwards: local (`-L`), remote (`-R`), dynamic (`-D`)
- “Forward-only” mode (port-forward without starting an interactive shell)

## Quick Start

### Prerequisites

- [Node.js](https://nodejs.org/) 22.16 or later recommended
- [Rust](https://rustup.rs/) toolchain
- [Tauri prerequisites](https://tauri.app/start/prerequisites/) for macOS

### Installation

```bash
# Clone the repository
git clone https://github.com/FusionbaseHQ/agents-ui.git
cd agents-ui

# Install dependencies
npm ci

# Run in development mode
npm run tauri dev
```

### Build for Production

```bash
bash scripts/build-macos.sh
```

The macOS build script remaps developer paths in Rust diagnostics and includes the desktop icons, fonts and matching PDF.js resources. Find the built application in `src-tauri/target/release/bundle/`.

Run `bash scripts/check-release.sh` for local checks. The [0.14.0 macOS checklist](docs/RELEASE_0.14.0.md) covers SSH, upgrades, signing, display recovery and release verification.

## Usage

### Workspaces & Projects

- Use **+ New** in the sidebar's `PROJECTS` header to create a project (local base path or an SSH target).
- Switch or create workspaces from the sidebar header; the `⋯` menu has `Collapse/Expand all` and workspace management.
- Type in the search box and use `↑`/`↓`/`Enter` to jump to any project or session.

### Creating Sessions

1. Click the **+** on a project in the sidebar to open its new-session menu
2. Choose **Terminal**, an agent (**Claude** / **Codex** / **Antigravity**), or **SSH / remote**
3. For a Terminal you can optionally set a name, command, and working directory

The session opens in that project's base path (or, for SSH projects, on the remote host in the project's root directory).

### Quick Agent Sessions

From a project's **+** menu, pick an agent to instantly launch a session:
- **Claude** - Start a Claude Code session (`claude`)
- **Codex** - Start an OpenAI Codex session (`codex`)
- **Antigravity** - Start a Google Antigravity session (`agy`)

On an SSH project, the agent runs on the remote host in the project's root directory.

> **Note:** Agent CLI tools must be installed and available on your PATH (locally or on the remote host).

### Files & Editor

- Open the file explorer to browse local or SSH directories.
- Drag files/folders from Finder into a folder in the explorer to copy/upload.
- Drag files/folders out of the explorer into Finder/Desktop to export (SSH items are downloaded to a temp file for the drag).
- Open files in the Monaco editor for local/SSH editing.

For local and SSH files, click the current folder name above the tree or press **⌘⇧G** (**Ctrl+Shift+G** on other platforms) while the tree has focus. Enter an absolute path such as `/workspace/api`, a path relative to the displayed folder, or `~/projects`. Press **Tab** to complete a folder name, **Enter** to open it and **Esc** to cancel. A direct path works even if you cannot list a parent directory, provided your account can traverse it and list the destination.

Use the up arrow, home button or a breadcrumb to move around. Right-click a folder to **Open as file tree root** or **Pin folder**. The dropdown keeps local pins and recent folders separate from those for each SSH target and user. Choose **Reveal terminal directory** when the terminal’s current folder is available. Locally, choose **Project folder** or **Worktree folder** to return to your starting point.

The tree remembers its location for each workspace, including individual Git worktrees. Quick Open follows it. Browsing leaves the terminal, the project's starting directory and open editor tabs alone.

### Command Palette

Press `Cmd+K` / `Ctrl+K` to open the command palette. Search and access:
- Pinned and saved prompts
- Recent recordings
- Active sessions
- Quick start actions

### Recording Sessions

1. Click the record button in the session topbar
2. Interact with your session as normal
3. Click stop to end recording
4. Access recordings in the slide panel (`Cmd+Shift+R`)

### Managing Prompts

1. Open the prompts panel (`Cmd+Shift+P`)
2. Click **+ New Prompt** to create a prompt
3. Pin important prompts for quick access
4. Use `Cmd+1-5` to quickly send pinned prompts

### Working with Projects

- Create projects to organize related sessions
- Set a base path for each project
- Assign environment configurations (optionally encrypted at rest on macOS)
- Enable asset templates per project

<details>
<summary><strong>Keyboard shortcuts</strong></summary>

| Action | macOS | Windows/Linux |
|--------|-------|---------------|
| Command Palette | `Cmd+K` | `Ctrl+K` |
| Search Workspace Files | `Cmd+P` | `Ctrl+P` |
| Show Keyboard Shortcuts | `Cmd+/` | `Ctrl+/` |
| New Session | `Cmd+T` | `Ctrl+Shift+T` |
| Close Tab / Session | `Cmd+W` | `Ctrl+Shift+W` |
| Cycle recent terminals / reverse | `Ctrl+Tab` / `Ctrl+Shift+Tab` | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| Prompts Panel | `Cmd+Shift+P` | `Ctrl+Shift+P` |
| Recordings Panel | `Cmd+Shift+R` | `Ctrl+Shift+R` |
| Assets Panel | `Cmd+Shift+A` | `Ctrl+Shift+A` |
| Timeline Panel | `Cmd+Shift+E` | `Ctrl+Shift+E` |
| Agent Panel | `Cmd+Shift+G` | `Ctrl+Shift+G` |
| Quick Prompt 1–5 | `Cmd+1`–`5` | `Ctrl+1`–`5` |
| Find in Terminal | `Cmd+F` | `Ctrl+Shift+F` |
| Editor: Find | `Cmd+F` | `Ctrl+F` |
| Editor: Save | `Cmd+S` | `Ctrl+S` |
| Editor: Close Tab | `Cmd+W` | `Ctrl+W` |

</details>

## Development

### Prerequisites

1. **Node.js** - [Download](https://nodejs.org/)
2. **Rust** - Install via [rustup](https://rustup.rs/):
   ```bash
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
   ```
3. **Tauri Prerequisites** - Follow the [official guide](https://tauri.app/start/prerequisites/) for your OS

### Development Mode

```bash
npm ci
npm run tauri dev
```

This starts the Vite dev server and Tauri development window with hot reload.

### Fresh Start (Clear Local Data)

Use `--clear-data` only with a disposable profile or after making a backup. It deletes local workspace state, its backup, recordings, server settings and the workspace cache. The reset runs once per launch with this flag. Reloading the window keeps the new workspace.

```bash
# Pass args through to the app binary (note the `--`)
npm run tauri dev -- -- --clear-data

# Or use the helper script
npm run tauri:dev:clear
```

On macOS you can also wipe app data from disk with:

```bash
scripts/purge-agents-ui-macos.sh --dry-run
scripts/purge-agents-ui-macos.sh
```

### Bundled Tools (macOS)

Agents UI bundles `nu` (Nushell), `agsh`, and `zellij` as Tauri sidecars under `src-tauri/bin` so the app runs without system dependencies. Nushell and Zellij are fetched from their GitHub releases; agsh is built from a local checkout.

```bash
./scripts/fetch-nu-macos.sh 0.104.0
./scripts/fetch-zellij-macos.sh latest
./scripts/build-agsh-macos.sh ../agsh   # or AGSH_DIR=/path/to/agsh
```

**Bundling local agsh.** Run `bash scripts/build-macos.sh` for a fresh DMG. The build hook compiles both Mac architectures from the current working tree in `../agsh` (or `AGSH_DIR`), including uncommitted changes on any branch. The build stops if that checkout is invalid or compilation fails. Contributors without a sibling checkout or an override can build with the committed [agsh 0.3.0 binaries](https://github.com/FusionbaseHQ/agsh/releases/tag/v0.3.0). The separate `tauri bundle` command repackages existing output without rebuilding the shell.

`tauri dev` refreshes the native architecture and warns if it needs to use a previous binary.

<details>
<summary><strong>Project structure</strong></summary>

```
.
├── src/                      # React frontend
│   ├── App.tsx               # Main application component
│   ├── SessionTerminal.tsx   # Terminal embedding (xterm.js)
│   ├── shellIntegration.ts   # OSC 133 shell integration state machine
│   ├── apiBridge.ts          # API/MCP bridge (command dispatch)
│   ├── CommandPalette.tsx    # Command palette UI
│   ├── SlidePanel.tsx        # Side panel component
│   ├── components/           # Editor, file explorer, modals, sections
│   ├── processEffects.ts     # Agent detection + shortcut definitions
│   └── styles.css            # Application styles + theme definitions
├── src-tauri/                # Rust backend (Tauri)
│   ├── src/                  # Commands + PTY + SSH + MCP + persistence
│   │   ├── mcp_server.rs     # MCP server (authenticated loopback HTTP on 127.0.0.1:45557/mcp)
│   │   ├── mcp_tools.rs      # MCP tool definitions + dispatch
│   │   ├── api_server.rs     # JSON-RPC API server (Unix socket)
│   │   └── pty.rs            # PTY management + shell integration setup
│   └── bin/                  # Bundled sidecars (macOS)
├── scripts/                  # Dev + packaging utilities
└── docs/                     # Demo assets
```

</details>

<details>
<summary><strong>Architecture</strong></summary>

Agents UI is built with:

- **[Tauri v2](https://tauri.app/)** - Native app framework with Rust backend
- **[React 18](https://react.dev/)** - Frontend UI framework
- **[xterm.js](https://xtermjs.org/)** - Terminal emulator for the web
- **[Monaco Editor](https://microsoft.github.io/monaco-editor/)** - Code editor
- **[Vite](https://vitejs.dev/)** - Frontend build tool

</details>

## Supported Agents

| Agent | Provider | CLI Command | Installation |
|-------|----------|-------------|--------------|
| Claude Code | Anthropic | `claude` | [Claude Code](https://claude.ai/code) |
| Codex | OpenAI | `codex` | [OpenAI Codex](https://openai.com/codex) |
| Antigravity | Google | `agy` | Google Antigravity CLI (`agy`) |

The application automatically detects running agents and displays their branded icons and activity status.

### Adding Custom Agents

- Reorder/enable agent shortcuts in the UI (sidebar + command palette).
- To add a new CLI for detection/icons, edit `src/processEffects.ts` to add support for additional tools:

```typescript
export const PROCESS_EFFECTS: ProcessEffect[] = [
  // Add your agent here
  {
    id: "my-agent",
    label: "My Agent",
    matchCommands: ["my-agent-cli"],
    idleAfterMs: 2000,
    iconSrc: myAgentIcon // Import your icon
  },
  // ... existing agents
];
```

## Security & Privacy

Agents UI runs local shells and can execute commands with **your user permissions**. Treat agent output as untrusted, and avoid running commands you don’t understand.

- **Storage on macOS** — With Keychain protection enabled, the app encrypts saved VNC passwords, environment settings, asset templates and recording inputs using a key in macOS Keychain. In plaintext mode these values are readable on disk. Remembering a VNC password is optional.
- **Canvas privacy** — Layouts, note text, URLs and file paths can appear in the local cache and the saved profile in plaintext. Keep credentials out of notes and preview URLs. Save edited files before leaving the app. A forced quit can lose pending edits.
- **Recordings may include secrets:** recordings can capture what you typed. Use recording sparingly when handling credentials.
- **SSH host list:** the SSH picker reads `~/.ssh/config` to list host aliases.
- **Updates** — Agents UI checks GitHub for new releases on startup and periodically. You can also check manually.
- **Recovery** — If the saved profile cannot be read, saving pauses to protect it. Check Activity for details. For locked data, grant Keychain access and choose **Retry**. Keep a backup of your profile before downgrading, since earlier versions may not understand encrypted templates or worktree sessions.

## FAQ

<details>
<summary><strong>Why a native app instead of a web app?</strong></summary>

Native apps provide:
- **Real PTY access** - Full terminal emulation with proper signals and job control
- **Better performance** - Direct system access without browser overhead
- **System integration** - Tray icons, native menus, file system access
- **Offline capability** - Works without an internet connection (agents may require it)
</details>

<details>
<summary><strong>Can I use this without AI agents?</strong></summary>

Yes! Agents UI works as a regular terminal multiplexer. Create sessions with a blank command to get a standard shell. The agent features are optional enhancements.
</details>

<details>
<summary><strong>Where is my data stored?</strong></summary>

All data is stored locally on your machine via Tauri's app data directory:
- **macOS:** `~/Library/Application Support/` (under the app’s bundle identifier)

Data includes projects, sessions, prompts, recordings, and settings.
</details>

<details>
<summary><strong>Does it work offline?</strong></summary>

The application itself works fully offline. However, AI agents typically require internet connectivity to communicate with their respective APIs.
</details>

<details>
<summary><strong>How do I install the agent CLIs?</strong></summary>

Each agent has its own installation process:
- **Claude Code:** Visit [claude.ai/code](https://claude.ai/code) for installation instructions
- **Codex:** Install via OpenAI's tools (`codex`)
- **Antigravity:** Install Google's Antigravity CLI (`agy`)

Ensure the CLI commands are available in your PATH.
</details>

<details>
<summary><strong>Can I customize the appearance?</strong></summary>

Agents UI ships with 11 built-in themes — switch via the settings menu (gear icon) or programmatically through the MCP `set_theme` tool. Available themes: Dawn, Sepia, Ember, Slate, Midnight, Cobalt, Neon, Forest, Matrix, Synthwave, and Quantum. You can also add custom themes by editing `src/styles.css`.
</details>

## Contributing

Contributions are welcome!

- Start here: `CONTRIBUTING.md`
- Community standards: `CODE_OF_CONDUCT.md`
- Security reports: `SECURITY.md`
- Getting help: `SUPPORT.md`

### Development Guidelines

- Follow existing code style and patterns
- Test changes on macOS (other platforms are welcome but currently not the focus)
- Update documentation for new features
- Keep commits focused and well-described

## License

AGPL-3.0-only. See `LICENSE`.

## Acknowledgments

- [Tauri](https://tauri.app/) - The native app framework that makes this possible
- [xterm.js](https://xtermjs.org/) - Terminal emulator for the web
- [Anthropic](https://anthropic.com/), [OpenAI](https://openai.com/), [Google](https://google.com/) - AI agent providers

---

<p align="center">
  Made with Tauri, React, and Rust
</p>
