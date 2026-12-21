//! A byte address is keyed by the opened file version, never by the tab
//! or by the decoder's request size. A prefetch and a seek share one flight
//! even when the requests only partially overlap.
use super::{
    source::{Opened, ReadAt, CHANGED},
    Result, MAX_BATCH, PAGE,
};
use std::collections::{BTreeSet, HashMap};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, LazyLock, Mutex,
};
use tokio::sync::{OnceCell, Semaphore};

const BUDGET: usize = 128 * 1024 * 1024;
static READS: Semaphore = Semaphore::const_new(6);
static READ_AHEAD: Semaphore = Semaphore::const_new(2);
static SERIAL: AtomicU64 = AtomicU64::new(1);
static POOL: LazyLock<Arc<Mutex<Pool>>> = LazyLock::new(|| Arc::new(Mutex::new(Pool::new(BUDGET))));

type Key = (u64, u64);
type Block = Arc<[u8]>;
type Batch = Vec<Block>;
struct Flight {
    first: u64,
    count: u64,
    speculative: bool,
    data: OnceCell<Result<Batch>>,
}

struct Pool {
    limit: usize,
    used: usize,
    clock: u64,
    pages: HashMap<Key, (Block, u64)>,
    order: BTreeSet<(u64, Key)>,
    loading: HashMap<Key, Arc<Flight>>,
}

impl Pool {
    fn new(limit: usize) -> Self {
        Self {
            limit,
            used: 0,
            clock: 0,
            pages: HashMap::new(),
            order: BTreeSet::new(),
            loading: HashMap::new(),
        }
    }

    fn put(&mut self, key: Key, data: Block) {
        self.clock += 1;
        self.used += data.len();
        if let Some((old, age)) = self.pages.insert(key, (data, self.clock)) {
            self.used -= old.len();
            self.order.remove(&(age, key));
        }
        self.order.insert((self.clock, key));
        while self.used > self.limit {
            let Some((_, key)) = self.order.pop_first() else {
                break;
            };
            if let Some((bytes, _)) = self.pages.remove(&key) {
                self.used -= bytes.len();
            }
        }
    }

    fn known(&self, key: Key) -> bool {
        self.pages.contains_key(&key) || self.loading.contains_key(&key)
    }

    fn get(&mut self, key: Key, touch: bool) -> Option<Block> {
        let (block, age) = self.pages.get_mut(&key)?;
        if touch {
            self.order.remove(&(*age, key));
            self.clock += 1;
            *age = self.clock;
            self.order.insert((*age, key));
        }
        Some(block.clone())
    }

    fn reserve(
        &mut self,
        (id, page): Key,
        limit: u64,
        speculative: bool,
        sequential: bool,
    ) -> Arc<Flight> {
        if let Some(f) = self.loading.get(&(id, page)) {
            return f.clone();
        }
        // A small audio packet often jumps just past a video boundary.
        // During playback include the intervening cold pages instead of
        // paying for another SSH round trip when video catches up.
        let first = if sequential {
            (page.saturating_sub((limit / 2).min(32))..page)
                .rfind(|&p| self.known((id, p)))
                .map_or(page, |p| p + 1)
        } else {
            page
        };
        let limit = (page - first + limit).min(MAX_BATCH);
        let count = (1..limit)
            .find(|n| self.known((id, first + n)))
            .unwrap_or(limit);
        let flight = Arc::new(Flight {
            first,
            count,
            speculative,
            data: OnceCell::new(),
        });
        for page in first..first + count {
            self.loading.insert((id, page), flight.clone());
        }
        flight
    }
}

pub(super) struct Cache {
    id: u64,
    pub size: u64,
    pub stamp: String,
    pub remote: bool,
    reader: Arc<dyn ReadAt>,
    pool: Arc<Mutex<Pool>>,
    lanes: Semaphore,
    pub fetched: AtomicU64,
    pub reads: AtomicU64,
    pub hits: AtomicU64,
    pub stale: AtomicBool,
    pub revoked: AtomicBool,
}

impl Cache {
    // Most decoder requests are individual samples already inside a single
    // resident page. Hand a reference to the delegate without queuing a
    // worker, holding the pool lock during callbacks or copying a Vec.
    pub fn resident(&self, start: u64, length: usize) -> Option<(Block, usize)> {
        let within = (start % PAGE) as usize;
        if length > PAGE as usize - within || self.check().is_err() {
            return None;
        }
        let page = self
            .pool
            .try_lock()
            .ok()?
            .get((self.id, start / PAGE), true)?;
        if within + length > page.len() {
            return None;
        }
        self.hits.fetch_add(1, Ordering::Relaxed);
        Some((page, within))
    }

    pub fn new(opened: Opened, remote: bool) -> Self {
        Self::in_pool(opened, remote, POOL.clone())
    }

    fn in_pool(opened: Opened, remote: bool, pool: Arc<Mutex<Pool>>) -> Self {
        let id = SERIAL.fetch_add(1, Ordering::Relaxed);
        let fetched = opened.head.len() as u64;
        if fetched > 0 {
            let mut store = pool.lock().unwrap();
            for (page, chunk) in opened.head.chunks(PAGE as usize).enumerate() {
                store.put((id, page as u64), chunk.into());
            }
        }
        Self {
            id,
            size: opened.size,
            stamp: opened.stamp,
            remote,
            reader: opened.reader,
            pool,
            lanes: Semaphore::new(3),
            fetched: AtomicU64::new(fetched),
            reads: AtomicU64::new(u64::from(fetched > 0)),
            hits: AtomicU64::new(0),
            stale: AtomicBool::new(false),
            revoked: AtomicBool::new(false),
        }
    }

    pub fn check(&self) -> Result<()> {
        if self.revoked.load(Ordering::Acquire) {
            return Err("The player has closed.".into());
        }
        if self.stale.load(Ordering::Acquire) {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    async fn fetch(&self, flight: &Flight) -> Result<Batch> {
        self.check()?;
        // Never let speculative work queue in front of actual decoder reads.
        let _ahead = if flight.speculative {
            Some(READ_AHEAD.try_acquire().map_err(|_| "Read-ahead busy.")?)
        } else {
            None
        };
        let _lane = if flight.speculative {
            self.lanes.try_acquire().map_err(|_| "Player busy.")?
        } else {
            self.lanes.acquire().await.map_err(|_| "Player closed.")?
        };
        let _permit = if flight.speculative {
            READS.try_acquire().map_err(|_| "Reader busy.")?
        } else {
            READS.acquire().await.map_err(|_| "Reader closed.")?
        };
        self.check()?;
        let source = self.reader.clone();
        let start = flight.first * PAGE;
        let size = (self.size - start).min(flight.count * PAGE) as usize;
        let speculative = flight.speculative;
        #[cfg(debug_assertions)]
        if self.remote {
            static LOG: LazyLock<bool> = LazyLock::new(|| {
                std::env::args_os()
                    .nth(1)
                    .is_some_and(|s| s == "--check-native-media")
                    && std::env::args_os().any(|a| a == "--loads")
            });
            if *LOG {
                eprintln!(
                    "range {} {} {}",
                    flight.first,
                    flight.count,
                    if speculative { "ahead" } else { "demand" }
                );
            }
        }
        let data =
            tauri::async_runtime::spawn_blocking(move || source.read_at(start, size, speculative))
                .await
                .map_err(|_| "Media reader stopped.")?;
        let data = match data {
            Ok(bytes) if bytes.len() == size => bytes,
            Err(error) if error != CHANGED => return Err(error),
            _ => {
                self.stale.store(true, Ordering::Release);
                return Err(CHANGED.into());
            }
        };
        self.check()?;
        self.reads.fetch_add(1, Ordering::Relaxed);
        self.fetched.fetch_add(data.len() as u64, Ordering::Relaxed);
        Ok(data.chunks(PAGE as usize).map(Block::from).collect())
    }

    async fn page(
        &self,
        page: u64,
        count: u64,
        speculative: bool,
        sequential: bool,
    ) -> Result<Block> {
        let key = (self.id, page);
        let max = count
            .clamp(1, MAX_BATCH)
            .min(self.size.div_ceil(PAGE) - page);
        loop {
            self.check()?;
            let flight = {
                let mut pool = self.pool.lock().unwrap();
                if let Some(data) = pool.get(key, !speculative) {
                    if !speculative {
                        self.hits.fetch_add(1, Ordering::Relaxed);
                    }
                    return Ok(data);
                }
                pool.reserve(key, max, speculative, sequential)
            };
            let data = flight
                .data
                .get_or_init(|| async {
                    let result = self.fetch(&flight).await;
                    let mut pool = self.pool.lock().unwrap();
                    for index in 0..flight.count {
                        let k = (self.id, flight.first + index);
                        pool.loading.remove(&k);
                        if let Ok(blocks) = &result {
                            pool.put(k, blocks[index as usize].clone());
                        }
                    }
                    result
                })
                .await;
            match data {
                Ok(batch) => return Ok(batch[(page - flight.first) as usize].clone()),
                // A background SSH slot can be unavailable. A foreground read
                // which joined that flight still gets a real attempt.
                Err(_) if !speculative && flight.speculative => continue,
                Err(error) => return Err(error.clone()),
            }
        }
    }

    pub async fn read(&self, start: u64, length: usize, batch: u64) -> Result<Vec<u8>> {
        self.read_range(start, length, batch, false).await
    }

    pub async fn read_range(
        &self,
        start: u64,
        length: usize,
        batch: u64,
        sequential: bool,
    ) -> Result<Vec<u8>> {
        let end = start
            .checked_add(length as u64)
            .filter(|n| *n <= self.size)
            .ok_or("Invalid media range.")?;
        let mut bytes = Vec::with_capacity(length);
        let mut off = start;
        while off < end {
            let page = off / PAGE;
            let block = self
                .page(
                    page,
                    batch.max(end.div_ceil(PAGE) - page),
                    false,
                    sequential,
                )
                .await?;
            let within = (off % PAGE) as usize;
            let take = (block.len() - within).min((end - off) as usize);
            bytes.extend_from_slice(&block[within..within + take]);
            off += take as u64;
        }
        Ok(bytes)
    }

    /// Find a single adjacent cold span, never scheduling an overlapping
    /// request just because a decoder is alternating between audio and video.
    pub async fn warm(&self, first: u64, limit: u64, reverse: bool) {
        let end = limit.min(self.size.div_ceil(PAGE));
        if first >= end {
            return;
        }
        let gap = {
            let pool = self.pool.lock().unwrap();
            let cold = |i: &u64| !pool.known((self.id, *i));
            if reverse {
                (first..end).rfind(cold).map(|p| {
                    let begin = (first..p)
                        .rev()
                        .take_while(cold)
                        .take((MAX_BATCH - 1) as usize)
                        .last()
                        .unwrap_or(p);
                    (begin, p + 1 - begin)
                })
            } else {
                (first..end).find(cold).map(|p| (p, end - p))
            }
        };
        if let Some((page, count)) = gap {
            let _ = self.page(page, count, true, false).await;
        }
    }

    // Refill when half a batch remains. Continually moving a one-second
    // window forward by one page would require one SSH process per page.
    pub fn forward(&self, first: u64, batch: u64, playing: bool) -> Option<(u64, u64)> {
        let end = self.size.div_ceil(PAGE);
        let threshold = if playing { batch / 2 + 1 } else { 1 };
        let pool = self.pool.try_lock().ok()?;
        let gap = (first..end.min(first + threshold)).find(|&p| !pool.known((self.id, p)))?;
        Some((gap, end.min(gap + batch)))
    }

    pub fn missing(&self, first: u64, limit: u64) -> bool {
        self.pool.try_lock().is_ok_and(|pool| {
            (first..limit.min(self.size.div_ceil(PAGE))).any(|p| !pool.known((self.id, p)))
        })
    }

    pub fn ranges(&self) -> Vec<[u64; 2]> {
        let mut pages: Vec<_> = self
            .pool
            .lock()
            .unwrap()
            .pages
            .keys()
            .filter_map(|&(id, p)| (self.id == id).then_some(p))
            .collect();
        pages.sort_unstable();
        let mut result: Vec<[u64; 2]> = Vec::new();
        for p in pages {
            let end = ((p + 1) * PAGE).min(self.size);
            match result.last_mut() {
                Some(range) if range[1] == p * PAGE => range[1] = end,
                _ => result.push([p * PAGE, end]),
            }
        }
        result
    }
}

impl Drop for Cache {
    fn drop(&mut self) {
        let Ok(mut pool) = self.pool.lock() else {
            return;
        };
        pool.loading.retain(|(id, _), _| *id != self.id);
        pool.order.retain(|(_, (id, _))| *id != self.id);
        let mut bytes = 0;
        pool.pages.retain(|(id, _), (data, _)| {
            if *id == self.id {
                bytes += data.len();
                false
            } else {
                true
            }
        });
        pool.used -= bytes;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tauri::async_runtime::{block_on, spawn};

    #[derive(Default)]
    struct Source {
        calls: Mutex<Vec<(u64, usize, bool)>>,
        fail_speculative: AtomicBool,
    }

    impl ReadAt for Source {
        fn read_at(&self, start: u64, length: usize, speculative: bool) -> Result<Vec<u8>> {
            self.calls
                .lock()
                .unwrap()
                .push((start, length, speculative));
            std::thread::sleep(Duration::from_millis(12));
            if speculative && self.fail_speculative.load(Ordering::Acquire) {
                return Err("Transient SSH failure".into());
            }
            Ok((0..length)
                .map(|i| ((start + i as u64) / PAGE) as u8)
                .collect())
        }
    }

    fn fixture(budget: u64) -> (Arc<Cache>, Arc<Source>) {
        let reader = Arc::new(Source::default());
        let pool = Arc::new(Mutex::new(Pool::new((budget * PAGE) as usize)));
        let opened = Opened {
            stamp: "fixture".into(),
            size: PAGE * 500,
            reader: reader.clone(),
            head: vec![],
        };
        (Arc::new(Cache::in_pool(opened, true, pool)), reader)
    }

    #[test]
    fn interleaved_packets_fill_small_gaps_once_but_random_seeks_stay_sparse() {
        let (c, source) = fixture(96);
        block_on(async {
            c.read(PAGE * 10, 3, 8).await.unwrap();
            c.read_range(PAGE * 23, 6, 16, true).await.unwrap();
            assert_eq!(c.ranges(), vec![[PAGE * 10, PAGE * 39]]);
            c.read_range(PAGE * 18, 5 * PAGE as usize, 16, true)
                .await
                .unwrap();
            assert_eq!(source.calls.lock().unwrap().len(), 2);
            c.read(PAGE * 43, 6, 16).await.unwrap();
            assert_eq!(
                c.ranges(),
                vec![[PAGE * 10, PAGE * 39], [PAGE * 43, PAGE * 59]]
            );
        });
    }

    #[test]
    fn expiring_a_version_releases_its_pages() {
        let (c, _) = fixture(10);
        let pool = c.pool.clone();
        block_on(c.read(PAGE * 7, 20, 3)).unwrap();
        assert_eq!(pool.lock().unwrap().used, PAGE as usize * 3);
        drop(c);
        let pool = pool.lock().unwrap();
        assert!(pool.pages.is_empty() && pool.order.is_empty() && pool.loading.is_empty());
        assert_eq!(pool.used, 0);
    }

    #[test]
    fn concurrent_seek_and_reverse_prefetch_share_even_partial_flights() {
        let (c, source) = fixture(32);
        block_on(async {
            let cache = c.clone();
            let warm = spawn(async move {
                cache.warm(14, 20, true).await;
            });
            for _ in 0..100 {
                if !source.calls.lock().unwrap().is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            let jobs: Vec<_> = (0..12)
                .map(|i| {
                    let cache = c.clone();
                    spawn(async move {
                        let bytes = cache
                            .read(19 * PAGE - 1 - i, PAGE as usize + 13, 1)
                            .await
                            .unwrap();
                        assert_eq!(bytes[0], 18);
                        assert_eq!(bytes[12], 19);
                        assert_eq!(*bytes.last().unwrap(), 20);
                    })
                })
                .collect();
            for job in jobs {
                job.await.unwrap();
            }
            warm.await.unwrap();
            c.warm(14, 21, false).await;
            assert_eq!(c.ranges(), vec![[14 * PAGE, 21 * PAGE]]);
            assert_eq!(c.reads.load(Ordering::Relaxed), 2);
            assert_eq!(c.fetched.load(Ordering::Relaxed), PAGE * 7);
            assert_eq!(source.calls.lock().unwrap().len(), 2);
            assert!(c.pool.lock().unwrap().loading.is_empty());
        });
    }

    #[test]
    fn warm_read_never_bridges_an_already_cached_island_and_lru_is_bounded() {
        let (c, source) = fixture(4);
        block_on(async {
            c.read(PAGE * 3, 20, 1).await.unwrap();
            c.warm(1, 5, false).await;
            assert_eq!(c.ranges(), vec![[PAGE, PAGE * 4]]);
            c.warm(1, 5, true).await;
            assert_eq!(c.ranges(), vec![[PAGE, PAGE * 5]]);
            assert_eq!(c.fetched.load(Ordering::Relaxed), PAGE * 4);
            assert!(c.resident(PAGE * 3, 12).is_some());
            c.read(7 * PAGE, 1, 1).await.unwrap();
            assert!(c.resident(PAGE, 1).is_none());
            assert!(c.resident(PAGE * 3, 12).is_some());
            assert_eq!(c.pool.lock().unwrap().used, PAGE as usize * 4);
            assert_eq!(source.calls.lock().unwrap().len(), 4);
        });
    }

    #[test]
    fn speculative_failure_is_retriable_and_refill_uses_low_watermark() {
        let (c, source) = fixture(64);
        block_on(async {
            source.fail_speculative.store(true, Ordering::Release);
            c.warm(10, 26, true).await;
            assert!(c.ranges().is_empty());
            c.read(10 * PAGE, 12, 16).await.unwrap();
            assert_eq!(c.forward(11, 16, true), None);
            assert_eq!(c.forward(18, 16, true), Some((26, 42)));
            assert_eq!(c.forward(19, 16, false), None);
            assert_eq!(c.forward(498, 8, true), Some((498, 500)));
            assert!(c.resident(11 * PAGE - 1, 2).is_none());
            assert_eq!(source.calls.lock().unwrap().len(), 2);
            c.revoked.store(true, Ordering::Release);
            assert!(c.resident(10 * PAGE, 1).is_none());
            assert!(c.read(PAGE * 10, 8, 1).await.is_err());
        });
    }
}
