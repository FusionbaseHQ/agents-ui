//! Duplex I/O for short Unix helper processes on an existing blocking worker.
//! The caller owns the child and process group, cancellation policy and output
//! limits. A full input or diagnostic pipe must never prevent another pipe
//! from making progress or disable timeout checks.
use std::io::{self, ErrorKind, Read, Write};
use std::os::fd::AsRawFd;
use std::process::{Child, ExitStatus, Output};
use std::time::{Duration, Instant};

const CHECK: Duration = Duration::from_millis(25);

pub(crate) enum Stream {
    Stdout,
    Stderr,
}

pub(crate) enum End {
    Exited(ExitStatus),
    Inherited(ExitStatus),
    TimedOut(Duration),
}

pub(crate) fn configure_pipe_nonblocking(pipe: &impl AsRawFd) -> io::Result<()> {
    let fd = pipe.as_raw_fd();
    // SAFETY: the owner keeps the descriptor open across both fcntl calls.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn pipe<T: AsRawFd>(fd: Option<T>, label: &str, name: &str) -> Result<T, String> {
    let fd = fd.ok_or_else(|| format!("{label} {name} pipe unavailable"))?;
    configure_pipe_nonblocking(&fd)
        .map_err(|error| format!("configure {label} {name} pipe failed: {error}"))?;
    Ok(fd)
}

fn descriptor(pipe: &Option<impl AsRawFd>, events: i16) -> libc::pollfd {
    libc::pollfd {
        fd: pipe.as_ref().map_or(-1, AsRawFd::as_raw_fd),
        events,
        revents: 0,
    }
}

fn transient(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted)
}

fn read(pipe: &mut Option<impl Read>, bytes: &mut [u8]) -> io::Result<usize> {
    let Some(reader) = pipe else { return Ok(0) };
    match reader.read(bytes) {
        Ok(0) => {
            *pipe = None;
            Ok(0)
        }
        Err(error) if transient(&error) => Ok(0),
        result => result,
    }
}

pub(crate) fn run(
    child: &mut Child,
    stdin: Option<&[u8]>,
    runtime: Option<Duration>,
    drain: Duration,
    label: &str,
    check: impl Fn() -> Result<(), String>,
    mut consume: impl FnMut(Stream, &[u8]) -> Result<(), String>,
) -> Result<End, String> {
    let start = Instant::now();
    let mut input = stdin.unwrap_or_default();
    let stdin = child.stdin.take();
    let mut writer = if input.is_empty() {
        drop(stdin);
        None
    } else {
        Some(pipe(stdin, label, "stdin")?)
    };
    let mut out = Some(pipe(child.stdout.take(), label, "stdout")?);
    let mut err = Some(pipe(child.stderr.take(), label, "stderr")?);
    let mut bytes = [0; 32 * 1024];
    let mut exited = None;
    let mut final_drain = None;
    let mut wait_without_pipes = Duration::from_millis(1);
    loop {
        check()?;
        if exited.is_none() {
            if let Some(status) = child
                .try_wait()
                .map_err(|error| format!("wait {label} failed: {error}"))?
            {
                exited = Some((status, Instant::now()));
            }
        }
        let mut wait = CHECK;
        if let Some((status, time)) = exited {
            // The direct process may exit with data still in the kernel.
            // A descendant can inherit the pipes, so bound the EOF wait.
            if !input.is_empty() {
                return Err(format!(
                    "write {label} stdin failed: child exited before accepting input"
                ));
            }
            if out.is_none() && err.is_none() {
                return Ok(End::Exited(status));
            }
            wait = wait.min(drain.saturating_sub(time.elapsed()));
        } else if let Some(runtime) = runtime {
            let left = runtime.saturating_sub(start.elapsed());
            if left.is_zero() {
                return Ok(End::TimedOut(runtime));
            }
            wait = wait.min(left);
        }
        if out.is_none() && err.is_none() && writer.is_none() {
            // A process can close all its pipes before it exits. Back off
            // only in this case, and keep checking cancellation and timeout.
            std::thread::sleep(wait.min(wait_without_pipes));
            wait_without_pipes = (wait_without_pipes * 2).min(CHECK);
            continue;
        }
        let mut fds = [
            descriptor(&out, libc::POLLIN),
            descriptor(&err, libc::POLLIN),
            descriptor(&writer, libc::POLLOUT),
        ];
        // SAFETY: Each fd belongs to a pipe held above, or is -1 (ignored).
        // poll writes revents into the live stack array before returning.
        let ready = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, wait.as_millis() as _) };
        if ready < 0 {
            let error = io::Error::last_os_error();
            if transient(&error) {
                continue;
            }
            return Err(format!("poll {label} failed: {error}"));
        }
        if let Some((status, time)) = exited {
            // After a suspend the drain interval may already have expired.
            // Consume buffered bytes before accepting an idle inherited pipe.
            if time.elapsed() >= drain {
                if ready == 0 {
                    return Ok(End::Inherited(status));
                }
                if final_drain.get_or_insert_with(Instant::now).elapsed() >= drain {
                    return Err(format!("{label} could not finish reading output"));
                }
            }
        }
        // One chunk per ready descriptor keeps a continuous output flood
        // from starving stdin, stderr or deadline checks. Read even on HUP.
        if fds[0].revents != 0 {
            let n = read(&mut out, &mut bytes)
                .map_err(|e| format!("read {label} stdout failed: {e}"))?;
            if n != 0 {
                consume(Stream::Stdout, &bytes[..n])?;
            }
        }
        if fds[1].revents != 0 {
            let n = read(&mut err, &mut bytes)
                .map_err(|e| format!("read {label} stderr failed: {e}"))?;
            if n != 0 {
                consume(Stream::Stderr, &bytes[..n])?;
            }
        }
        if fds[2].revents != 0 {
            if let Some(w) = &mut writer {
                match w.write(&input[..input.len().min(bytes.len())]) {
                    Ok(0) => return Err(format!("write {label} stdin failed: zero-length write")),
                    Ok(n) => {
                        input = &input[n..];
                        if input.is_empty() {
                            writer = None;
                        }
                    }
                    Err(error) if transient(&error) => {}
                    Err(error) => return Err(format!("write {label} stdin failed: {error}")),
                }
            }
        }
    }
}

// Continue draining after reaching either limit. Shell helpers need complete
// responses, while CLI registration only needs a bounded diagnostic prefix.
pub(crate) fn capture(
    child: &mut Child,
    label: &str,
    timeout: Duration,
    stdout_limit: usize,
    stderr_limit: usize,
    timeout_error: impl FnOnce() -> String,
) -> Result<(Output, bool), String> {
    let mut stdout = Vec::with_capacity(stdout_limit.min(8192));
    let mut stderr = Vec::new();
    let mut exceeded = false;
    let end = run(
        child,
        None,
        Some(timeout),
        Duration::from_millis(200),
        label,
        || Ok(()),
        |stream, bytes| {
            let (out, limit) = match stream {
                Stream::Stdout => (&mut stdout, stdout_limit),
                Stream::Stderr => (&mut stderr, stderr_limit),
            };
            let take = bytes.len().min(limit - out.len());
            exceeded |= take != bytes.len();
            out.extend_from_slice(&bytes[..take]);
            Ok(())
        },
    )?;
    match end {
        End::Exited(status) => Ok((
            Output {
                status,
                stdout,
                stderr,
            },
            exceeded,
        )),
        End::Inherited(_) => Err(format!("{label} could not finish reading output")),
        End::TimedOut(_) => Err(timeout_error()),
    }
}
