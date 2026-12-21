//! AVAssetResourceLoader delegate. AVFoundation asks for the ranges it
//! needs, usually a few bytes of metadata or one encoded sample. Requests
//! are retained on a serial dispatch queue. Read workers only receive offsets and
//! a session. Cancellation drops a request before any further fetch.
use super::super::{Result, Session};
use super::platform::{guarded, loader_queue, on_loader, url_asset, Object};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObject};
use objc2::{class, define_class, msg_send, AllocAnyThread, DefinedClass};
use objc2_foundation::{NSData, NSObjectProtocol, NSString};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::sync::{LazyLock, Mutex};

static NEXT: AtomicU64 = AtomicU64::new(1);

struct Job {
    request: Object,
    data: Object,
    stream: Arc<Session>,
    offset: u64,
    end: u64,
    deferrals: u8,
}

// SAFETY: a serial dispatch queue can run on different worker threads.
// The retained AVAssetResourceLoadingRequest and its child are only
// messaged and released on that queue. Tokio workers receive a token.
unsafe impl Send for Job {}
static JOBS: LazyLock<Mutex<HashMap<u64, Job>>> = LazyLock::new(Default::default);

fn take(token: u64) -> Option<Job> {
    JOBS.lock().unwrap().remove(&token)
}

#[cfg(debug_assertions)]
static TRACE: LazyLock<bool> = LazyLock::new(|| {
    std::env::args_os()
        .nth(1)
        .is_some_and(|a| a == "--check-native-media")
        && std::env::args_os().any(|a| a == "--ranges")
});

fn stopped(request: &AnyObject) -> bool {
    unsafe {
        let cancelled: Bool = msg_send![request, isCancelled];
        let finished: Bool = msg_send![request, isFinished];
        cancelled.as_bool() || finished.as_bool()
    }
}

fn fail(request: &AnyObject) {
    if stopped(request) {
        return;
    }
    unsafe {
        let domain = NSString::from_str("AgentsMedia");
        let err: Object = msg_send![class!(NSError), errorWithDomain:&*domain,
            code:1isize, userInfo:std::ptr::null::<AnyObject>()];
        let _: () = msg_send![request, finishLoadingWithError:&*err];
    }
}

fn read(mut job: Job) {
    if stopped(&job.request) {
        return;
    }
    if job.offset >= job.end {
        unsafe {
            let _: () = msg_send![&*job.request, finishLoading];
        }
        return;
    }
    let stream = job.stream.clone();
    let at = job.offset;
    // Never allocate an unbounded 'read to end' buffer. Re-check native
    // cancellation after each chunk before scheduling the next.
    let len = (job.end - at).min(256 * 1024) as usize;
    if job.end - at == len as u64 {
        if let Some((page, start)) = stream.asset.bytes.resident(at, len) {
            let data = NSData::with_bytes(&page[start..start + len]);
            unsafe {
                let _: () = msg_send![&*job.data,respondWithData:&*data];
                let _: () = msg_send![&*job.request, finishLoading];
            }
            stream.after_read(at, len);
            return;
        }
    }
    let token = NEXT.fetch_add(1, Ordering::Relaxed);
    // Audio packets can race seconds ahead of video in an interleaved
    // movie. Backpressure only an uncached read ahead of a running clock.
    // Cap the delay even if a decoder waits without changing its status.
    if job.deferrals < 12 && stream.distant(at) {
        job.deferrals += 1;
        JOBS.lock().unwrap().insert(token, job);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
            on_loader(move || {
                if let Some(job) = take(token) {
                    read(job);
                }
            });
        });
        return;
    }
    job.deferrals = 0;
    JOBS.lock().unwrap().insert(token, job);
    tauri::async_runtime::spawn(async move {
        let result = stream.read(at, len).await;
        on_loader(move || {
            let Some(mut job) = take(token) else { return };
            if stopped(&job.request) {
                return;
            }
            let Ok(bytes) = result else {
                return fail(&job.request);
            };
            let data = NSData::with_bytes(&bytes);
            unsafe {
                let _: () = msg_send![&*job.data, respondWithData:&*data];
            }
            job.offset += bytes.len() as u64;
            read(job);
        });
    });
}

pub(super) fn cancel(session: &Arc<Session>) {
    let session = session.clone();
    on_loader(move || {
        let removed = JOBS
            .lock()
            .unwrap()
            .extract_if(|_, j| Arc::ptr_eq(&j.stream, &session))
            .map(|(_, j)| j)
            .collect::<Vec<_>>();
        for job in removed {
            fail(&job.request);
        }
    });
}

pub(super) struct State {
    stream: Arc<Session>,
    url: String,
    uti: String,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements. Delegate callbacks
    // are serialized on the queue supplied to setDelegate:queue: below.
    #[unsafe(super(NSObject))]
    #[ivars = State]
    pub(super) struct AgentsMediaLoader;

    impl AgentsMediaLoader {
        #[unsafe(method(resourceLoader:shouldWaitForLoadingOfRequestedResource:))]
        fn start(&self, _loader:&AnyObject, request:&AnyObject) -> Bool {
            let ok = guarded(|| self.serve(request)).unwrap_or(false);
            Bool::new(ok)
        }

        #[unsafe(method(resourceLoader:didCancelLoadingRequest:))]
        fn cancel(&self, _loader:&AnyObject, request:&AnyObject) {
            let _=guarded(||JOBS.lock().unwrap().retain(|_,j| !std::ptr::eq(&*j.request,request)));
        }
    }

    unsafe impl NSObjectProtocol for AgentsMediaLoader {}
);

impl AgentsMediaLoader {
    pub(super) fn create(id: &str, stream: Arc<Session>) -> Result<(Object, Retained<Self>)> {
        let format = stream.asset.format;
        // AVFoundation requires a non-file scheme to use the delegate.
        // This URL is private to the asset and contains no filesystem path.
        let address = format!("agentsmedia://asset/{id}.{}", format.ext);
        unsafe {
            let url: Object =
                msg_send![class!(NSURL), URLWithString:&*NSString::from_str(&address)];
            let asset = url_asset(&url)?;
            let ext = NSString::from_str(format.ext);
            let kind: Option<Object> = msg_send![class!(UTType), typeWithFilenameExtension:&*ext];
            let uti = kind
                .map(|v| {
                    let name: Retained<NSString> = msg_send![&*v, identifier];
                    name.to_string()
                })
                .ok_or("Unknown media type.")?;
            let allocated = Self::alloc().set_ivars(State {
                stream,
                url: address,
                uti,
            });
            let delegate: Retained<Self> = msg_send![super(allocated), init];
            let loader: Object = msg_send![&*asset, resourceLoader];
            let _: () = msg_send![&*loader, setDelegate:&*delegate, queue:loader_queue()];
            Ok((asset, delegate))
        }
    }

    fn serve(&self, request: &AnyObject) -> bool {
        let state = self.ivars();
        if state.stream.check().is_err() || stopped(request) {
            return false;
        }
        let size = state.stream.asset.bytes.size;
        // SAFETY: AVAssetResourceLoadingRequest and its children are used on
        // the delegate queue, including the response and finish messages.
        unsafe {
            let req: Object = msg_send![request, request];
            let Some(url): Option<Object> = msg_send![&*req, URL] else {
                return false;
            };
            let address: Retained<NSString> = msg_send![&*url, absoluteString];
            if address.to_string() != state.url {
                return false;
            }
            let info: Option<Object> = msg_send![request, contentInformationRequest];
            if let Some(info) = info {
                let uti = NSString::from_str(&state.uti);
                let _: () = msg_send![&*info, setContentType:&*uti];
                let _: () = msg_send![&*info, setContentLength:size as i64];
                let _: () = msg_send![&*info, setByteRangeAccessSupported:Bool::YES];
                // Advertise the random-access source. Otherwise AVFoundation
                // buffers a progressive download, even for a paused clip.
                let supports: Bool = msg_send![&*info,respondsToSelector:objc2::sel!(setEntireLengthAvailableOnDemand:)];
                if supports.as_bool() {
                    let _: () = msg_send![&*info,setEntireLengthAvailableOnDemand:Bool::YES];
                } else if state.stream.asset.bytes.remote {
                    *state.stream.error.lock().unwrap() =
                        Some("This macOS version cannot stream SSH media on demand.".into());
                    fail(request);
                    return true;
                }
            }
            let Some(data): Option<Object> = msg_send![request, dataRequest] else {
                let _: () = msg_send![request, finishLoading];
                return true;
            };
            let offset: i64 = msg_send![&*data, requestedOffset];
            let current: i64 = msg_send![&*data, currentOffset];
            let length: isize = msg_send![&*data, requestedLength];
            let all: Bool = msg_send![&*data, requestsAllDataToEndOfResource];
            #[cfg(debug_assertions)]
            if *TRACE {
                eprintln!("request {offset} {length} {}", all.as_bool());
            }
            if offset < 0 || current < 0 || length < 0 {
                return false;
            }
            let start = offset.max(current) as u64;
            let end = if all.as_bool() {
                size
            } else {
                (offset as u64).saturating_add(length as u64).min(size)
            };
            if start > size {
                return false;
            }
            if state.stream.asset.bytes.remote && all.as_bool() && size - start > super::super::PAGE
            {
                // Refuse a progressive download, even for an unrecognized
                // container. A short read of the final page is harmless.
                *state.stream.error.lock().unwrap() = Some(
                    "This format requires a full download and cannot be streamed over SSH.".into(),
                );
                fail(request);
                return true;
            }
            let Some(request) = Retained::retain(std::ptr::from_ref(request).cast_mut()) else {
                return false;
            };
            read(Job {
                request,
                data,
                stream: state.stream.clone(),
                offset: start,
                end,
                deferrals: 0,
            });
            true
        }
    }
}
