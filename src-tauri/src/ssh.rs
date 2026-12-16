use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Default, Clone)]
struct HostOptions {
    host_name: Option<String>,
    user: Option<String>,
    port: Option<u16>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SshHostEntry {
    pub alias: String,
    pub host_name: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(target_family = "unix")]
    {
        std::env::var("HOME").ok().map(PathBuf::from)
    }
    #[cfg(not(target_family = "unix"))]
    {
        std::env::var("USERPROFILE").ok().map(PathBuf::from)
    }
}

fn is_concrete_host_alias(pattern: &str) -> bool {
    let p = pattern.trim();
    if p.is_empty() {
        return false;
    }
    if p.starts_with('!') {
        return false;
    }
    !p.chars().any(|c| matches!(c, '*' | '?' | '[' | ']'))
}

fn merge_first_wins(dst: &mut HostOptions, src: &HostOptions) {
    if dst.host_name.is_none() {
        dst.host_name = src.host_name.clone();
    }
    if dst.user.is_none() {
        dst.user = src.user.clone();
    }
    if dst.port.is_none() {
        dst.port = src.port;
    }
}

fn tokenize_line(line: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut chars = line.chars().peekable();

    while let Some(c) = chars.next() {
        if quote.is_none() && c == '#' {
            break;
        }

        if c == '\\' {
            if let Some(next) = chars.next() {
                cur.push(next);
            }
            continue;
        }

        if c == '"' || c == '\'' {
            match quote {
                Some(q) if q == c => quote = None,
                None => quote = Some(c),
                _ => cur.push(c),
            }
            continue;
        }

        if quote.is_none() && c.is_whitespace() {
            if !cur.is_empty() {
                tokens.push(cur.clone());
                cur.clear();
            }
            while matches!(chars.peek(), Some(p) if p.is_whitespace()) {
                chars.next();
            }
            continue;
        }

        cur.push(c);
    }

    if !cur.is_empty() {
        tokens.push(cur);
    }

    tokens
}

fn contains_glob(s: &str) -> bool {
    s.chars().any(|c| matches!(c, '*' | '?' | '['))
}

const MAX_SSH_INCLUDE_FILES: usize = 256;

fn matches_glob(pattern: &str, text: &str) -> bool {
    // Parse pattern into tokens so matching runs in O(P * T) without exponential backtracking.
    enum GlobToken {
        Star,
        Any,
        Literal(char),
        Class { negate: bool, ranges: Vec<(char, char)> },
    }

    let pat: Vec<char> = pattern.chars().collect();
    let txt: Vec<char> = text.chars().collect();
    let mut tokens: Vec<GlobToken> = Vec::with_capacity(pat.len());
    let mut pi = 0usize;
    while pi < pat.len() {
        match pat[pi] {
            '*' => {
                if !matches!(tokens.last(), Some(GlobToken::Star)) {
                    tokens.push(GlobToken::Star);
                }
                pi += 1;
            }
            '?' => {
                tokens.push(GlobToken::Any);
                pi += 1;
            }
            '[' => {
                let mut j = pi + 1;
                let mut negate = false;
                if j < pat.len() && pat[j] == '!' {
                    negate = true;
                    j += 1;
                }
                let mut ranges = Vec::new();
                while j < pat.len() && pat[j] != ']' {
                    if j + 2 < pat.len() && pat[j + 1] == '-' && pat[j + 2] != ']' {
                        ranges.push((pat[j], pat[j + 2]));
                        j += 3;
                    } else {
                        ranges.push((pat[j], pat[j]));
                        j += 1;
                    }
                }
                if j < pat.len() && pat[j] == ']' {
                    tokens.push(GlobToken::Class { negate, ranges });
                    pi = j + 1;
                } else {
                    // Unclosed bracket expression; treat '[' literally.
                    tokens.push(GlobToken::Literal('['));
                    pi += 1;
                }
            }
            c => {
                tokens.push(GlobToken::Literal(c));
                pi += 1;
            }
        }
    }

    let n = txt.len();
    let mut prev = vec![false; n + 1];
    let mut curr = vec![false; n + 1];
    prev[0] = true;

    for token in &tokens {
        curr.fill(false);
        match token {
            GlobToken::Star => {
                let mut seen = false;
                for ti in 0..=n {
                    if prev[ti] {
                        seen = true;
                    }
                    curr[ti] = seen;
                }
            }
            GlobToken::Any => {
                for ti in 1..=n {
                    curr[ti] = prev[ti - 1];
                }
            }
            GlobToken::Literal(c) => {
                for ti in 1..=n {
                    if prev[ti - 1] && txt[ti - 1] == *c {
                        curr[ti] = true;
                    }
                }
            }
            GlobToken::Class { negate, ranges } => {
                for ti in 1..=n {
                    if !prev[ti - 1] {
                        continue;
                    }
                    let ch = txt[ti - 1] as u32;
                    let in_set = ranges
                        .iter()
                        .any(|&(start, end)| (start as u32) <= ch && ch <= (end as u32));
                    if if *negate { !in_set } else { in_set } {
                        curr[ti] = true;
                    }
                }
            }
        }
        std::mem::swap(&mut prev, &mut curr);
    }

    prev[n]
}

fn expand_tilde(path: &str, home: &Path) -> PathBuf {
    if path == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = path.strip_prefix("~/") {
        return home.join(rest);
    }
    PathBuf::from(path)
}

fn glob_paths(pattern: &Path) -> Vec<PathBuf> {
    let has_glob = pattern.components().any(|component| match component {
        std::path::Component::Normal(part) => part.to_str().is_some_and(contains_glob),
        _ => false,
    });
    if !has_glob {
        return vec![pattern.to_path_buf()];
    }

    // Walk components instead of round-tripping the full pattern through a
    // lossy String. An exact non-UTF-8 parent prefix remains usable; only the
    // UTF-8 component containing the config glob needs text matching.
    let mut roots = vec![PathBuf::new()];
    for component in pattern.components() {
        let std::path::Component::Normal(part) = component else {
            for root in &mut roots {
                root.push(component.as_os_str());
            }
            continue;
        };
        let glob = part.to_str().filter(|part| contains_glob(part));
        let mut next_roots: Vec<PathBuf> = Vec::new();

        for root in &roots {
            let Some(glob) = glob else {
                let next = root.join(part);
                if next.exists() {
                    next_roots.push(next);
                }
                continue;
            };

            let dir = if root.as_os_str().is_empty() {
                Path::new(".")
            } else {
                root.as_path()
            };
            let read_dir = match fs::read_dir(dir) {
                Ok(rd) => rd,
                Err(_) => continue,
            };

            for entry in read_dir.flatten() {
                if next_roots.len() >= MAX_SSH_INCLUDE_FILES {
                    break;
                }
                let name = entry.file_name();
                let Some(name) = name.to_str() else {
                    // Do not invent a replacement filename that could resolve
                    // to a different SSH include file.
                    continue;
                };
                if matches_glob(glob, name) {
                    next_roots.push(entry.path());
                }
            }
            if next_roots.len() >= MAX_SSH_INCLUDE_FILES {
                break;
            }
        }

        roots = next_roots;
    }

    roots
}

fn collect_from_config(
    config_path: &Path,
    out: &mut HashMap<String, HostOptions>,
    visited: &mut HashSet<PathBuf>,
    depth: usize,
    ignore_read_errors: bool,
) -> Result<(), String> {
    if depth > 12 {
        return Ok(());
    }

    let canonical = fs::canonicalize(config_path).unwrap_or_else(|_| config_path.to_path_buf());
    if !visited.insert(canonical) {
        return Ok(());
    }

    let raw = match fs::read_to_string(config_path) {
        Ok(s) => s,
        Err(e) if ignore_read_errors => {
            eprintln!("ssh config read failed: {config_path:?}: {e}");
            return Ok(());
        }
        Err(e) => return Err(format!("ssh config read failed: {e}")),
    };

    let base_dir = config_path.parent().unwrap_or_else(|| Path::new("."));
    let home = home_dir().unwrap_or_else(|| PathBuf::from("."));

    let mut current_patterns: Vec<String> = Vec::new();
    let mut current_options = HostOptions::default();

    let flush = |patterns: &Vec<String>,
                 options: &HostOptions,
                 out: &mut HashMap<String, HostOptions>| {
        if patterns.is_empty() {
            return;
        }
        for pat in patterns {
            if !is_concrete_host_alias(pat) {
                continue;
            }
            let alias = pat.trim().to_string();
            let entry = out.entry(alias).or_insert_with(HostOptions::default);
            merge_first_wins(entry, options);
        }
    };

    for line in raw.lines() {
        let tokens = tokenize_line(line);
        if tokens.is_empty() {
            continue;
        }
        let key = tokens[0].to_lowercase();

        match key.as_str() {
            "include" => {
                for include_raw in tokens.iter().skip(1) {
                    let mut include_path = expand_tilde(include_raw, &home);
                    if include_path.is_relative() {
                        include_path = base_dir.join(include_path);
                    }

                    let mut paths = glob_paths(&include_path);
                    paths.sort();

                    for p in paths {
                        if p.is_file() {
                            collect_from_config(&p, out, visited, depth + 1, true)?;
                        }
                    }
                }
            }
            "host" => {
                flush(&current_patterns, &current_options, out);
                current_patterns = tokens.iter().skip(1).cloned().collect();
                current_options = HostOptions::default();
            }
            "match" => {
                flush(&current_patterns, &current_options, out);
                current_patterns.clear();
                current_options = HostOptions::default();
            }
            "hostname" => {
                if current_patterns.is_empty() {
                    continue;
                }
                let value = tokens
                    .iter()
                    .skip(1)
                    .cloned()
                    .collect::<Vec<String>>()
                    .join(" ")
                    .trim()
                    .to_string();
                if !value.is_empty() {
                    current_options.host_name = Some(value);
                }
            }
            "user" => {
                if current_patterns.is_empty() {
                    continue;
                }
                let value = tokens
                    .iter()
                    .skip(1)
                    .cloned()
                    .collect::<Vec<String>>()
                    .join(" ")
                    .trim()
                    .to_string();
                if !value.is_empty() {
                    current_options.user = Some(value);
                }
            }
            "port" => {
                if current_patterns.is_empty() {
                    continue;
                }
                let value = tokens.get(1).map(|s| s.trim()).unwrap_or("");
                if let Ok(port) = value.parse::<u16>() {
                    current_options.port = Some(port);
                }
            }
            _ => {}
        }
    }

    flush(&current_patterns, &current_options, out);
    Ok(())
}

#[tauri::command]
pub async fn list_ssh_hosts() -> Result<Vec<SshHostEntry>, String> {
    tauri::async_runtime::spawn_blocking(list_ssh_hosts_sync)
        .await
        .map_err(|e| format!("list_ssh_hosts task failed: {e}"))?
}

pub(crate) fn list_ssh_hosts_sync() -> Result<Vec<SshHostEntry>, String> {
    let home = home_dir().ok_or("unable to determine home directory")?;
    let config_path = home.join(".ssh").join("config");
    if !config_path.exists() {
        return Ok(Vec::new());
    }

    let mut visited: HashSet<PathBuf> = HashSet::new();
    let mut entries: HashMap<String, HostOptions> = HashMap::new();
    collect_from_config(&config_path, &mut entries, &mut visited, 0, false)?;

    let mut out: Vec<SshHostEntry> = entries
        .into_iter()
        .map(|(alias, opts)| SshHostEntry {
            alias,
            host_name: opts.host_name,
            user: opts.user,
            port: opts.port,
        })
        .collect();

    out.sort_by(|a, b| a.alias.to_lowercase().cmp(&b.alias.to_lowercase()));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{expand_tilde, glob_paths, matches_glob};
    use std::path::{Path, PathBuf};

    #[test]
    fn glob_matcher_is_linear_on_adversarial_wildcards_and_supports_classes() {
        assert!(matches_glob("host-[0-9]?", "host-4a"));
        assert!(!matches_glob("host-[!0-9]?", "host-4a"));
        assert!(matches_glob("host-[!0-9]?", "host-xa"));
        assert!(matches_glob("unclosed[a", "unclosed[a"));

        // Exponential backtracking would hang for hours here; DP finishes in microseconds.
        let text = "a".repeat(60);
        assert!(!matches_glob("*a*a*a*a*a*a*a*a*b", &text));
        assert!(matches_glob("*a*a*a*a*a*a*a*a*", &text));
    }

    #[test]
    fn tilde_expansion_preserves_literal_whitespace() {
        let home = Path::new("/home/literal user ");
        assert_eq!(
            expand_tilde("  include path  ", home),
            PathBuf::from("  include path  ")
        );
        assert_eq!(
            expand_tilde("~/  nested include  ", home),
            home.join("  nested include  ")
        );
    }

    #[test]
    fn config_include_glob_preserves_exact_unicode_filename() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "agents-ui-ssh-glob-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).expect("create glob test root");
        let exact = root.join("  lowerCase-目录-🚀  ");
        std::fs::write(&exact, "test").expect("create exact include file");

        let mut matches = glob_paths(&root.join("*"));
        matches.sort();
        assert_eq!(matches, vec![exact]);
        std::fs::remove_dir_all(root).expect("remove glob test root");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn config_include_glob_does_not_lossily_rewrite_parent_path() {
        use std::os::unix::ffi::OsStringExt;

        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "agents-ui-ssh-non-utf8-{}-{unique}",
            std::process::id()
        ));
        let parent = root.join(std::ffi::OsString::from_vec(vec![b'p', 0x80, b't']));
        std::fs::create_dir_all(&parent).expect("create exact non-UTF-8 parent");
        let exact = parent.join("literal-include");
        std::fs::write(&exact, "test").expect("create exact include file");

        assert_eq!(glob_paths(&parent.join("*")), vec![exact]);
        std::fs::remove_dir_all(root).expect("remove non-UTF-8 glob test root");
    }
}
