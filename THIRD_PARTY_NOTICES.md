# Third-Party Notices

Agents UI depends on and/or redistributes third-party open source software. Those components are licensed by their respective authors under their own terms.

## Notable components

- Tauri
- Rust crates (see `src-tauri/Cargo.lock`)
- React / Vite / TypeScript dependencies (see `package-lock.json`)
- xterm.js (terminal emulator)
- Monaco Editor, PDF.js and the PDF.js font, color and decoder resources
- JetBrains Mono (bundled font)
- Alacritty Terminal (`alacritty_terminal`, native terminal grid)
- noVNC (`@novnc/novnc`, MPL-2.0 — VNC/RFB client library)
- rustls and AWS-LC (TLS for remote desktops)

## Bundled binaries (macOS)

The macOS bundle includes three command-line tools from `src-tauri/bin`. See the upstream projects for source, license texts and notices.

- [agsh](https://github.com/FusionbaseHQ/agsh) — agent shell
- [Nushell](https://github.com/nushell/nushell) — `nu`
- [Zellij](https://github.com/zellij-org/zellij) — terminal multiplexer

If you distribute Agents UI, you are responsible for ensuring you comply with all applicable third-party licenses.

