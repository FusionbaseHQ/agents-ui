//! Fetch sibling folders in one supervised, read-only SSH request. File
//! sizes and file contents are never needed by the workspace picker.
use super::{
    ensure_within_root, remote_frame_tokens, remote_script_error, run_ssh_read_only_script,
    search_remote_files, FsEntry, NulFrameCursor, ReadScope, SshOpPriority,
    MAX_REMOTE_DIRECTORY_ENTRIES, SFTP_LIST_STDOUT_LIMIT,
};
use crate::files::picker::{Names, Scan};

pub(crate) const BATCH: usize = 8;

fn scope(generation: u64, scan: Scan) -> ReadScope {
    ReadScope {
        generation: Some(generation),
        scan: Some(scan),
    }
}

pub(crate) fn search(
    target: String,
    root: String,
    query: String,
    limit: usize,
    generation: u64,
    scan: Scan,
) -> Result<Vec<FsEntry>, String> {
    search_remote_files(target, root, query, Some(limit), scope(generation, scan))
}

// Paths travel as individually quoted arguments, never as lines. Each folder
// ends with E, or X when unreadable/over the same limit as the file tree.
// Avoid descending through symlinks. These tests are POSIX shell builtins.
const SAMPLE: &str = r#"set -e
magic=$1
trailer=$2
limit=$3
shift 3
printf '%s\000' "$magic"
for dir do
  if [ ! -d "$dir" ] || [ ! -r "$dir" ] || [ ! -x "$dir" ]; then
    printf 'X\000'
    continue
  fi
  prefix=$dir
  if [ "$prefix" = / ]; then prefix=""; fi
  count=0
  for entry in "$prefix"/* "$prefix"/.[!.]* "$prefix"/..?*; do
    if [ -L "$entry" ]; then kind=f
    elif [ -d "$entry" ]; then kind=d
    elif [ -e "$entry" ]; then kind=f
    else continue
    fi
    count=$((count + 1))
    if [ "$count" -gt "$limit" ]; then break; fi
    printf '%s\000%s\000' "$kind" "${entry##*/}"
  done
  if [ "$count" -gt "$limit" ]; then printf 'X\000'
  else printf 'E\000'
  fi
done
printf '%s\000' "$trailer"
"#;

fn parse(
    bytes: &[u8],
    magic: &str,
    trailer: &str,
    directories: usize,
) -> Result<Vec<Option<Names>>, String> {
    let mut frame = NulFrameCursor::new(
        bytes,
        magic.as_bytes(),
        trailer.as_bytes(),
        "ssh file sample",
    )?;
    let mut result = Vec::new();
    for _ in 0..directories {
        let mut names = Names::default();
        loop {
            let kind = frame.required_field()?;
            if kind == b"E" || kind == b"X" {
                result.push((kind == b"E").then_some(names));
                break;
            }
            if names.dirs.len() + names.files.len() >= MAX_REMOTE_DIRECTORY_ENTRIES {
                return Err("Remote sample exceeded its directory limit".into());
            }
            let name =
                super::decode_remote_path_output(frame.required_field()?, "ssh file sample")?;
            if matches!(name, "" | "." | "..") || name.contains('/') {
                return Err("Invalid remote sample filename".into());
            }
            match kind {
                b"d" => names.dirs.push(name.to_owned()),
                b"f" => names.files.push(name.to_owned()),
                _ => return Err("Invalid remote sample marker".into()),
            }
        }
    }
    if frame.next_field()?.is_some() {
        return Err("Unexpected remote sample folder".into());
    }
    Ok(result)
}

pub(crate) fn list(
    target: &str,
    root: &str,
    dirs: &[String],
    generation: u64,
    scan: Scan,
) -> Result<Vec<Option<Names>>, String> {
    if dirs.is_empty() || dirs.len() > BATCH {
        return Err("Invalid remote folder batch".into());
    }
    let (magic, trailer) = remote_frame_tokens("SAMPLE")?;
    let mut args = vec![
        magic.clone(),
        trailer.clone(),
        MAX_REMOTE_DIRECTORY_ENTRIES.to_string(),
    ];
    for dir in dirs {
        args.push(ensure_within_root(root, dir)?.1);
    }
    let result = run_ssh_read_only_script(
        target,
        SAMPLE,
        &args,
        scope(generation, scan),
        SFTP_LIST_STDOUT_LIMIT,
        SshOpPriority::Foreground,
        "ssh file sample",
    );
    let output = match result {
        Err(err) if err.contains("output exceeded") && !scan.cancelled() => {
            // A collection of otherwise valid folders may exceed the single
            // operation budget. Split it without increasing the byte limit.
            if dirs.len() == 1 {
                return Ok(vec![None]);
            }
            let (left, right) = dirs.split_at(dirs.len() / 2);
            let mut first = list(target, root, left, generation, scan)?;
            first.extend(list(target, root, right, generation, scan)?);
            return Ok(first);
        }
        other => other?,
    };
    if !output.status.success() {
        return Err(remote_script_error("ssh file sample failed", &output));
    }
    parse(&output.stdout, &magic, &trailer, dirs.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_frames_reject_ambiguous_partial_and_invalid_names() {
        let frame = |bytes: &[u8]| parse(bytes, "open", "end", 1);
        for bytes in [
            &b"open\0f\0leaf\0end\0"[..],
            b"open\0E\0E\0end\0",
            b"open\0d\0../escape\0E\0end\0",
            b"open\0d\0..\0E\0end\0",
            b"open\0f\0\0E\0end\0",
            b"open\0open\0E\0end\0",
            b"open\0p\0FIFO\0E\0end\0",
            b"open\0E\0end\0end\0",
            b"open\0E\0en",
        ] {
            assert!(frame(bytes).is_err());
        }
        assert!(frame(b"open\0f\0bad\xff\0E\0end\0")
            .err()
            .unwrap()
            .contains("not valid UTF-8"));
        let mut data = b"open\0".to_vec();
        for _ in 0..=MAX_REMOTE_DIRECTORY_ENTRIES {
            data.extend_from_slice(b"d\0folder\0");
        }
        data.extend_from_slice(b"E\0end\0");
        assert!(frame(&data).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn local_script_preserves_quoted_names_and_isolates_a_missing_or_capped_sibling() {
        use std::{fs, os::unix::fs::symlink, process::Command};
        let root = std::env::temp_dir().join(format!("agents-sample-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let first = root.join("first ' folder\n");
        let second = root.join("other");
        fs::create_dir(&first).unwrap();
        fs::create_dir(&second).unwrap();
        let files = [
            "a\nb",
            "'single'",
            " a → b ",
            "..two",
            ".hidden",
            "中🥧",
            "a\\b",
            "*",
        ];
        for name in files {
            fs::write(first.join(name), "").unwrap();
        }
        fs::create_dir(first.join("nested")).unwrap();
        symlink(&root, first.join("link")).unwrap();
        fs::write(second.join("ok"), "").unwrap();
        for limit in [1, MAX_REMOTE_DIRECTORY_ENTRIES] {
            let out = Command::new("/bin/sh")
                .env_clear()
                .args([
                    "-c",
                    SAMPLE,
                    "--",
                    "test-begin",
                    "test-end",
                    &limit.to_string(),
                ])
                .arg(&first)
                .arg(root.join("absent"))
                .arg(&second)
                .output()
                .unwrap();
            assert!(out.status.success());
            let items = parse(&out.stdout, "test-begin", "test-end", 3).unwrap();
            if limit == 1 {
                assert!(items[0].is_none());
            } else {
                let names = items[0].as_ref().unwrap();
                assert_eq!(names.dirs, ["nested"]);
                assert_eq!(names.files.len(), files.len() + 1);
                for name in files.into_iter().chain(["link"]) {
                    assert!(names.files.iter().any(|s| s == name), "missing {name:?}");
                }
            }
            assert!(items[1].is_none());
            assert_eq!(items[2].as_ref().unwrap().files, ["ok"]);
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_interrupts_the_current_read_without_retry_or_master_reset() {
        use std::{
            process::Command,
            time::{Duration, Instant},
        };
        let (scan, _guard) = Scan::test_run();
        // The renderer restart test changes the process-wide generation.
        // Keep this test specific to cancellation of a still-live renderer.
        let _registry = super::super::registry_test_lock().lock().unwrap();
        let generation = super::super::current_ssh_transfer_generation();
        let mut cmd = Command::new("/bin/sleep");
        cmd.arg("5");
        let worker = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(100));
            crate::files::picker::cancel_all();
        });
        let start = Instant::now();
        let error = super::super::run_command_bounded(
            cmd,
            None,
            1024,
            scope(generation, scan),
            Some(Duration::from_secs(3)),
            "picker test",
        )
        .unwrap_err();
        worker.join().unwrap();
        assert_eq!(error, super::super::SEARCH_CANCELLED);
        assert!(!super::super::supervisor_error_is_retryable(&error));
        assert!(start.elapsed() < Duration::from_secs(2));
    }
}
