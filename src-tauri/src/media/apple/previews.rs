//! Bounded reverse scrub history across all active native video views.
//! The decoder gets at most one outstanding preview per player and the
//! most recent destination replaces any intermediate pointer samples.
use super::super::transport::Target;
use super::image::{Generator, Image, Still};
use super::platform::on_main;
use super::view::View;
use objc2::runtime::AnyObject;
use std::cell::RefCell;
use std::collections::VecDeque;
use std::time::{Duration, Instant};

const MAX_BYTES: usize = 32 * 1024 * 1024;
type Key = (String, u64);

thread_local! {
    static HISTORY: RefCell<VecDeque<(Key,Image)>> = const { RefCell::new(VecDeque::new()) };
}

fn show(key: &Key, view: &View) -> bool {
    HISTORY.with(|entries| {
        let mut entries = entries.borrow_mut();
        let Some(i) = entries.iter().position(|(k, _)| k == key) else {
            return false;
        };
        let entry = entries.remove(i).unwrap();
        view.display(Some(&entry.1));
        entries.push_back(entry);
        true
    })
}

fn insert(key: Key, image: Image) {
    HISTORY.with(|entries| {
        let mut entries = entries.borrow_mut();
        let mut bytes = image.bytes() + entries.iter().map(|(_, i)| i.bytes()).sum::<usize>();
        while bytes > MAX_BYTES || entries.len() >= 96 {
            let Some((_, removed)) = entries.pop_front() else {
                return;
            };
            bytes -= removed.bytes();
        }
        entries.push_back((key, image));
    });
}

pub(super) struct Previews {
    id: String,
    generator: Option<Generator>,
    latest: Option<Target>,
    current: Option<(u64, Instant)>,
    generation: u64,
    pub hits: u64,
    #[cfg(debug_assertions)]
    pub decoded: u64,
}

impl Previews {
    pub fn new(id: &str) -> Self {
        Self {
            id: id.to_owned(),
            generator: None,
            latest: None,
            current: None,
            generation: 0,
            hits: 0,
            #[cfg(debug_assertions)]
            decoded: 0,
        }
    }

    pub fn request(&mut self, asset: &AnyObject, view: &View, target: Target) {
        let key = (self.id.clone(), target.time.to_bits());
        if show(&key, view) {
            self.hits += 1;
            self.latest = None;
            return;
        }
        self.latest = Some(target);
        if self
            .current
            .is_some_and(|(_, at)| at.elapsed() < Duration::from_millis(350))
        {
            return;
        }
        let generator = self
            .generator
            .get_or_insert_with(|| Generator::new(asset, 768, 768));
        if self.current.is_some() {
            generator.cancel();
        }
        let token = self.generation.wrapping_add(1);
        self.generation = token;
        self.current = Some((token, Instant::now()));
        let result = generator.generate(target.seek);
        tauri::async_runtime::spawn(async move {
            let result = result
                .await
                .unwrap_or_else(|_| Err("Preview cancelled.".into()));
            on_main(move || {
                super::with_player(&key.0, |player| {
                    if let Some(view) = &player.view {
                        player.previews.complete(
                            &player.decoder.asset,
                            view,
                            token,
                            target,
                            result,
                        );
                    }
                })
            });
        });
    }

    fn complete(
        &mut self,
        asset: &AnyObject,
        view: &View,
        token: u64,
        target: Target,
        result: Still,
    ) {
        if self.current.map(|v| v.0) != Some(token) {
            return;
        }
        self.current = None;
        let latest = self.latest.take();
        if let Ok((image, _)) = result {
            #[cfg(debug_assertions)]
            {
                self.decoded += 1;
            }
            // A cache hit for a newer target must never be replaced by a
            // late callback. Otherwise show successive completed samples.
            if latest.is_some() {
                view.display(Some(&image));
            }
            insert((self.id.clone(), target.time.to_bits()), image);
        }
        if let Some(next) = latest.filter(|v| *v != target) {
            self.request(asset, view, next);
        }
    }

    pub fn end(&mut self) {
        self.latest = None;
        if self.current.take().is_some() {
            if let Some(generator) = &self.generator {
                generator.cancel();
            }
        }
    }

    pub fn close(&mut self) {
        self.end();
        HISTORY.with(|entries| entries.borrow_mut().retain(|((id, _), _)| *id != self.id));
    }
}
