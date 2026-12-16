# Vendored Tauri / Wry Patch Inventory

This directory overrides `tauri`, `tauri-runtime-wry`, and `wry` via `.cargo/config.toml` (`[patch.crates-io]`).

## Why These Crates Are Vendored

Introduced in commit `5204ba0` (*"fix: harden macOS display wake recovery"*) to recover cleanly when macOS WebKit terminates the `WKWebView` web content process after display sleep / wake topology transitions. Upstream Tauri `2.11.5` / `wry` `0.55.1` did not expose `WKNavigationDelegate::webViewWebContentProcessDidTerminate:` to Tauri applications.

## Base Upstream Revisions

| Crate | Version | Upstream Commit (`.cargo_vcs_info.json`) |
|-------|---------|------------------------------------------|
| `tauri` | `2.11.5` | `7cd71369c00978a3783b6ae3e9972358abbe4ae6` |
| `tauri-runtime-wry` | `2.11.4` | `ca90b46b2e2cbbc981dae1b809f4af4343fe0558` |
| `wry` | `0.55.1` | `a5bf203a1c8dbb3583588382538d6521655222a8` |

## Local Patch Surface

1. **`wry`** (`src/lib.rs`, `src/wkwebview/mod.rs`, `src/wkwebview/navigation.rs`):
   - Adds `with_on_web_content_process_terminate_handler` on `WebViewBuilderExtMacOS` / `PlatformSpecificWebViewAttributes`.
   - Wires `WKNavigationDelegate`'s `webViewWebContentProcessDidTerminate:` callback to invoke the registered handler.
2. **`tauri-runtime-wry`** (`src/lib.rs`):
   - Propagates `PendingWebview::on_web_content_process_terminate_handler` to `wry::WebViewBuilder::with_on_web_content_process_terminate_handler`.
3. **`tauri`** (`src/app.rs`, `src/manager/mod.rs`, `src/manager/webview.rs`, `src/event/mod.rs`, `src/webview/mod.rs`):
   - Exposes `Builder::on_web_content_process_terminate` (used by `src-tauri/src/main.rs` to trigger `display_recovery::handle_main_web_content_terminated` and `browser::handle_main_web_content_terminated`).
   - Guards `unlisten_js_script` against `listeners[eventId]` being `undefined` (prevents `Unhandled promise rejection: undefined is not an object (evaluating 'listeners[eventId].handlerId')` when `unlisten()` races ahead of `listen_js`'s async `webview.eval` under React StrictMode or double-unlisten), deletes the JS entry, and queues serialized JS cleanup from `Webview::unlisten_js`.

## Upgrade / De-Vendoring Checklist

When upgrading Tauri/Wry or applying security updates:
1. Check whether upstream `wry` / `tauri` now ships `on_web_content_process_terminate` (or equivalent `webViewWebContentProcessDidTerminate` hook).
2. If upstream supports it natively, migrate `src-tauri/src/main.rs` to the upstream hook, delete `src-tauri/vendor/`, and remove `[patch.crates-io]` from `.cargo/config.toml`.
3. Until then, apply upstream security/minor updates by re-vendoring the target crates.io versions and re-applying the minimal 3-crate patch surface listed above, then verify `cargo test --manifest-path src-tauri/Cargo.toml -- display_recovery::tests browser::tests`.
