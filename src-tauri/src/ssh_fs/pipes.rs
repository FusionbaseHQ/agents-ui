//! Preserve SSH-specific cancellation, output bounds and failure reporting.
use super::{push_bounded_tail, ReadScope, SupervisedChild, SCP_DIAGNOSTIC_TAIL_BYTES};
use crate::child_pipes::{self, End, Stream};
use std::process::Output;
use std::time::Duration;

pub(super) fn run(
    child: &mut SupervisedChild,
    stdin: Option<&[u8]>,
    limit: usize,
    scope: ReadScope,
    runtime: Option<Duration>,
    label: &str,
) -> Result<Output, String> {
    let mut stdout = Vec::with_capacity(limit.min(8192));
    let mut stderr = Vec::new();
    let end = child_pipes::run(
        child,
        stdin,
        runtime,
        Duration::from_millis(250),
        label,
        || scope.check(),
        |stream, bytes| {
            match stream {
                Stream::Stdout if bytes.len() > limit - stdout.len() => {
                    return Err(format!(
                        "{label} output exceeded the {limit}-byte safety limit"
                    ));
                }
                Stream::Stdout => stdout.extend_from_slice(bytes),
                Stream::Stderr => push_bounded_tail(&mut stderr, bytes, SCP_DIAGNOSTIC_TAIL_BYTES),
            }
            Ok(())
        },
    )?;
    let status = match end {
        End::Exited(status) | End::Inherited(status) => status,
        End::TimedOut(limit) => {
            return Err(format!(
                "{label} exceeded the {} second safety deadline",
                limit.as_secs()
            ))
        }
    };
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh_fs::run_command_bounded;
    use std::process::Command;
    use std::time::Instant;

    fn run_script(script: &str, data: &[u8], limit: usize) -> Result<Output, String> {
        let mut command = Command::new("/bin/sh");
        command.env_clear().args(["-c", script]);
        run_command_bounded(
            command,
            Some(data),
            limit,
            None,
            Some(Duration::from_secs(4)),
            "pipe test",
        )
    }

    #[test]
    fn large_duplex_command_preserves_stdout_and_separate_stderr_tail() {
        let data: Vec<_> = (0..(5 * 1024 * 1024 + 135))
            .map(|n| (n % 251) as u8)
            .collect();
        let limit = SCP_DIAGNOSTIC_TAIL_BYTES;
        // Fill stderr before accepting stdin. Writing all input first would
        // deadlock, and stdout must still echo the entire binary payload.
        let result = run_script(
            "printf '%131072s:done' '' >&2; exec /bin/cat",
            &data,
            data.len(),
        )
        .unwrap();
        assert!(result.status.success());
        assert_eq!(result.stdout.len(), data.len());
        assert!(result.stdout == data);
        assert_eq!(result.stderr.len(), limit);
        assert!(result.stderr[..limit - 5].iter().all(|b| *b == b' '));
        assert!(result.stderr.ends_with(b":done"));
    }

    #[test]
    fn reads_buffered_bytes_after_exit_and_handles_empty_piped_input() {
        for _ in 0..15 {
            let result = run_script(
                "if read -r line; then exit 7; fi; printf 'last'; printf 'diagnosis' >&2; exit 42",
                b"",
                4,
            )
            .unwrap();
            assert_eq!(result.status.code(), Some(42));
            assert_eq!(result.stdout, b"last");
            assert_eq!(result.stderr, b"diagnosis");
        }
        let error = run_script("printf '12345'", b"", 4).unwrap_err();
        assert!(error.contains("output exceeded"), "{error}");
        let error = run_script("exit 0", &vec![0; 4 * 1024 * 1024], 4).unwrap_err();
        assert!(error.contains("stdin failed"), "{error}");
    }

    #[test]
    fn a_descendant_inheriting_output_does_not_hold_the_worker_open() {
        let start = Instant::now();
        let result = run_script("printf done; /bin/sleep 8 & exit 0", b"", 4).unwrap();
        assert!(result.status.success());
        assert_eq!(result.stdout, b"done");
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn early_eof_does_not_complete_a_command_that_is_still_running() {
        let result = run_script("exec 1>&- 2>&-; /bin/sleep 0.1; exit 17", b"", 0).unwrap();
        assert_eq!(result.status.code(), Some(17));
    }
}
