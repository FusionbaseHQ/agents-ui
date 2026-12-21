mod decoder;
#[cfg(debug_assertions)]
pub(crate) mod diagnostic;
mod image;
mod loader;
mod platform;
mod view;

use super::{
    surface::Layout,
    transport::{Command, Settings, Snapshot},
    Result, Session,
};
use platform::{guarded, on_main};
use std::sync::Arc;
mod player;
mod previews;

use super::Index;
use player::Player;
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::oneshot;
use view::View;

thread_local! {
    static PLAYERS: RefCell<HashMap<String, Player>> = RefCell::new(HashMap::new());
}

fn with_player(id: &str, f: impl FnOnce(&mut Player)) {
    PLAYERS.with(|players| {
        if let Some(player) = players.borrow_mut().get_mut(id) {
            f(player);
        }
    });
}

fn start(mut player: Player) -> Result<()> {
    let stream = player.stream.clone();
    stream.check()?;
    let id = player.id.clone();
    if PLAYERS.with(|players| players.borrow().contains_key(&id)) {
        return Err("This player is already attached.".into());
    }
    player.refresh();
    PLAYERS.with(|players| players.borrow_mut().insert(id.clone(), player));
    if stream.asset.format.video && stream.asset.index.get().is_none() {
        tauri::async_runtime::spawn(async move {
            let asset = &stream.asset;
            // Closing one tab during indexing must not poison a warm reopen.
            let _ = asset
                .index
                .get_or_try_init(|| async {
                    let result = Index::load(&stream).await;
                    stream.check()?;
                    Ok::<_, String>(result)
                })
                .await;
            on_main(move || with_player(&id, Player::refresh));
        });
    }
    Ok(())
}

pub(super) async fn attach(
    webview: &tauri::Webview,
    id: String,
    stream: Arc<Session>,
    settings: Settings,
    time: f64,
    events: tauri::ipc::Channel<Snapshot>,
) -> Result<()> {
    let (tx, rx) = oneshot::channel();
    crate::display_recovery::with_webview_balanced(webview, move |owner| {
        let result = guarded(|| {
            stream.check()?;
            let mut player = Player::new(
                id,
                stream,
                settings,
                time,
                Box::new(move |state| {
                    let _ = events.send(state);
                }),
            )?;
            // SAFETY: this callback runs with the main WKWebView borrowed
            // on the main queue. Only a weak reference survives the call.
            player.view = Some(unsafe { View::new(owner, &player.decoder.player)? });
            start(player)
        });
        let _ = tx.send(result);
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|_| "Media attachment interrupted.")??
}

fn seek_complete(id: String, token: u64, ok: bool) {
    with_player(&id, |player| player.seek_complete(token, ok));
}

pub(super) fn layout(id: String, layout: Option<Layout>, revision: u64) {
    on_main(move || {
        with_player(&id, |player| {
            if let Some(view) = &mut player.view {
                view.project(layout, revision);
            }
        })
    });
}

pub(super) fn control(id: String, cmd: Command, revision: u64) {
    on_main(move || {
        with_player(&id, |player| {
            if revision > player.revision {
                player.revision = revision;
                player.control(cmd);
            }
        })
    });
}

pub(super) async fn capture(id: String, width: u32, height: u32) -> Result<Vec<u8>> {
    static TOKEN: AtomicU64 = AtomicU64::new(1);
    let token = TOKEN.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    let key = id.clone();
    on_main(move || {
        let request = PLAYERS.with(|players| -> Result<_> {
            let mut players = players.borrow_mut();
            let player = players.get_mut(&key).ok_or("This media tab has closed.")?;
            player.stream.check()?;
            let state = player.snapshot();
            if state.seeking || state.width == 0 || state.duration <= 0. || state.error.is_some() {
                return Err("Wait for a decoded video frame before capturing.".into());
            }
            if player.captures.len() >= 2 {
                return Err("Another frame capture is in progress.".into());
            }
            let now = player
                .decoder
                .clock()?
                .time
                .min((state.duration - 0.0001).max(0.));
            let time = super::transport::Target::at(
                now,
                state.duration,
                player.stream.asset.index.get().and_then(Option::as_ref),
            )
            .seek;
            let generator = image::Generator::new(&player.decoder.asset, width, height);
            let task = generator.generate(time);
            player.captures.insert(token, generator);
            Ok(task)
        });
        let _ = tx.send(request);
    });
    let job = rx.await.map_err(|_| "Media capture interrupted.")??;
    let result = tokio::time::timeout(Duration::from_secs(12), job).await;
    on_main(move || {
        with_player(&id, |player| {
            if let Some(generator) = player.captures.remove(&token) {
                generator.cancel();
            }
        })
    });
    let (image, _) = result
        .map_err(|_| "Frame capture timed out.")?
        .map_err(|_| "Frame capture cancelled.")??;
    tauri::async_runtime::spawn_blocking(move || image.png())
        .await
        .map_err(|_| "Frame encoder stopped.")?
}

pub(super) fn close(id: String) {
    on_main(move || {
        if let Some(player) = PLAYERS.with(|players| players.borrow_mut().remove(&id)) {
            player.close();
        }
    });
}

pub(super) fn reset() {
    on_main(|| {
        let stale = PLAYERS.with(|players| {
            players
                .borrow_mut()
                .extract_if(|_, p| p.stream.closed.load(Ordering::Acquire))
                .collect::<Vec<_>>()
        });
        for (_, player) in stale {
            player.close();
        }
    });
}
