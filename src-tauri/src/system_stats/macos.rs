//! Read host counters directly. No sampler thread runs while the UI is hidden.
use std::mem::size_of;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

unsafe extern "C" {
    fn mach_host_self() -> libc::host_t;
    fn host_page_size(host: libc::host_t, size: *mut libc::vm_size_t) -> libc::kern_return_t;
}

fn host() -> libc::host_t {
    // Keep one send right for the process lifetime, shared across samples.
    static HOST: OnceLock<libc::host_t> = OnceLock::new();
    // SAFETY: this Mach trap takes no arguments and returns a port name.
    *HOST.get_or_init(|| unsafe { mach_host_self() })
}

type Ticks = [u32; libc::CPU_STATE_MAX as usize];

fn ticks() -> Option<Ticks> {
    let mut ticks = [0; libc::CPU_STATE_MAX as usize];
    let mut count = ticks.len() as u32;
    // SAFETY: host_cpu_load_info contains exactly CPU_STATE_MAX natural_t
    // counters. The kernel receives the capacity in 32-bit words.
    let result = unsafe {
        libc::host_statistics(
            host(),
            libc::HOST_CPU_LOAD_INFO,
            ticks.as_mut_ptr().cast(),
            &mut count,
        )
    };
    (result == libc::KERN_SUCCESS && count == libc::HOST_CPU_LOAD_INFO_COUNT).then_some(ticks)
}

fn cpu_usage(previous: Ticks, current: Ticks) -> Option<f64> {
    let delta: [u64; libc::CPU_STATE_MAX as usize] =
        std::array::from_fn(|i| current[i].wrapping_sub(previous[i]) as u64);
    let total = delta.iter().sum::<u64>();
    let busy = total - delta[libc::CPU_STATE_IDLE as usize];
    (total > 0).then(|| 100.0 * busy as f64 / total as f64)
}

pub(super) fn cpu_percent() -> Option<f64> {
    static PREVIOUS: Mutex<Option<(Instant, Ticks)>> = Mutex::new(None);
    let mut previous = PREVIOUS.lock().ok()?;
    let current = ticks()?;
    let now = Instant::now();
    let (at, previous) = previous.replace((now, current))?;
    // A long spell on a remote project or asleep isn't a current sample.
    if now.duration_since(at) > Duration::from_secs(15) {
        return None;
    }
    cpu_usage(previous, current)
}

fn memory_sizes() -> Option<(u64, u64)> {
    static SIZES: OnceLock<(u64, u64)> = OnceLock::new();
    if let Some(sizes) = SIZES.get() {
        return Some(*sizes);
    }
    let mut total = 0u64;
    let mut length = size_of::<u64>();
    let mut page_size = 0;
    // SAFETY: hw.memsize writes a 64-bit integer and receives its exact
    // capacity. host_page_size writes a single vm_size_t to a live local.
    unsafe {
        if libc::sysctlbyname(
            c"hw.memsize".as_ptr(),
            (&mut total as *mut u64).cast(),
            &mut length,
            std::ptr::null_mut(),
            0,
        ) != 0
            || length != size_of::<u64>()
            || total == 0
            || host_page_size(host(), &mut page_size) != libc::KERN_SUCCESS
            || page_size == 0
        {
            return None;
        }
    }
    Some(*SIZES.get_or_init(|| (total, page_size as u64)))
}

pub(super) fn memory_bytes() -> Option<(u64, u64, u64)> {
    let (total, page_size) = memory_sizes()?;
    let mut count = libc::HOST_VM_INFO64_COUNT;
    // SAFETY: the SDK struct contains integer counters. Zero initialization
    // is valid, and the count matches its capacity in Mach integer words.
    let mut stats: libc::vm_statistics64 = unsafe { std::mem::zeroed() };
    let result = unsafe {
        libc::host_statistics64(
            host(),
            libc::HOST_VM_INFO64,
            (&mut stats as *mut libc::vm_statistics64).cast(),
            &mut count,
        )
    };
    if result != libc::KERN_SUCCESS || count < 3 {
        return None;
    }
    // vm_stat reports speculative pages separately. Mach's free_count
    // already includes them. Match the status bar's free + inactive metric.
    let pages = stats.free_count as u64 + stats.inactive_count as u64;
    let free = pages.saturating_mul(page_size).min(total);
    Some((total - free, free, total))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_counts_idle_nice_wrap_and_no_new_sample() {
        assert_eq!(cpu_usage([0; 4], [1, 2, 6, 1]), Some(40.0));
        assert_eq!(cpu_usage([u32::MAX, 0, 0, 0], [1, 0, 2, 0]), Some(50.0));
        assert_eq!(cpu_usage([4; 4], [4; 4]), None);
        assert_eq!(cpu_usage([0; 4], [0, 0, 9, 0]), Some(0.0));
    }

    #[test]
    fn host_counter_layout_matches_the_sdk() {
        assert_eq!(size_of::<Ticks>(), size_of::<libc::host_cpu_load_info>());
        let start = ticks().expect("CPU counters");
        let (used, available, total) = memory_bytes().expect("VM counters");
        assert_eq!(used + available, total);
        assert!(used > 0 && available > 0);
        assert!(start != [0; 4]);
    }
}
