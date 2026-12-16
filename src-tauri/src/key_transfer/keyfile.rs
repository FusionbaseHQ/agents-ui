//! Reads OpenSSH private key files for transfer, applying the same rules as
//! the iPhone app's importer so a key accepted here also imports there.
//! Only public metadata ever leaves this module as a summary.

use super::crypto::{sha256, SecretBytes};
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use base64::Engine;
use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

pub const MAX_KEY_FILE_BYTES: u64 = 128 * 1024;
const BEGIN: &str = "-----BEGIN OPENSSH PRIVATE KEY-----";
const END: &str = "-----END OPENSSH PRIVATE KEY-----";
const MAGIC: &[u8] = b"openssh-key-v1\0";
const MAX_LABEL_BYTES: usize = 120;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeySummary {
    pub path: String,
    pub name: String,
    pub algorithm: String,
    pub fingerprint: String,
    pub passphrase_protected: bool,
    /// Why this key cannot be sent; `None` when it can.
    pub problem: Option<String>,
}

pub struct KeyFile {
    /// The de-armored openssh-key-v1 bytes (possibly passphrase-encrypted).
    pub binary: SecretBytes,
    pub summary: KeySummary,
}

pub fn ssh_directory() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".ssh"))
}

/// Expands a leading `~/`; the rest of the path is used exactly as typed.
pub fn resolve_path(input: &str) -> Result<PathBuf, String> {
    let path = if let Some(rest) = input.strip_prefix("~/") {
        PathBuf::from(std::env::var_os("HOME").ok_or("Your home folder could not be found.")?)
            .join(rest)
    } else {
        PathBuf::from(input)
    };
    if !path.is_absolute() {
        return Err(
            "Enter the full path to the private key file, for example ~/.ssh/id_ed25519."
                .to_string(),
        );
    }
    Ok(path)
}

/// Lists OpenSSH private keys in ~/.ssh. Unsupported keys are included with
/// a `problem` so the user can see why they cannot be chosen.
pub fn list_keys() -> Vec<KeySummary> {
    let Some(directory) = ssh_directory() else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&directory) else {
        return Vec::new();
    };
    let mut keys: Vec<KeySummary> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            let name = path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            !name.ends_with(".pub")
                && !name.starts_with("known_hosts")
                && !name.starts_with("authorized_keys")
                && name != "config"
        })
        .filter(|path| has_openssh_header(path))
        .filter_map(|path| read_key_file(&path).ok().map(|key| key.summary))
        .collect();
    keys.sort_by(|a, b| a.name.cmp(&b.name));
    keys
}

fn has_openssh_header(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() || metadata.len() > MAX_KEY_FILE_BYTES {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut head = [0u8; BEGIN.len()];
    file.read_exact(&mut head).is_ok() && head == *BEGIN.as_bytes()
}

pub fn read_key_file(path: &Path) -> Result<KeyFile, String> {
    let metadata =
        fs::metadata(path).map_err(|_| "The key file could not be opened.".to_string())?;
    if !metadata.is_file() {
        return Err("Choose a private key file, not a folder.".to_string());
    }
    if metadata.len() > MAX_KEY_FILE_BYTES {
        return Err("The key file is larger than 128 KiB.".to_string());
    }
    let mut file =
        fs::File::open(path).map_err(|_| "The key file could not be opened.".to_string())?;
    let mut contents = SecretBytes::zeroed(metadata.len() as usize);
    file.read_exact(contents.as_mut_slice())
        .map_err(|_| "The key file could not be read.".to_string())?;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "SSH key".to_string());
    let binary = dearmor(contents.as_slice())?;
    let mut summary = inspect(binary.as_slice())?;
    summary.path = path.to_string_lossy().into_owned();
    summary.name = name;
    Ok(KeyFile { binary, summary })
}

/// Label sent to the iPhone: the file name, limited to what the app accepts.
pub fn transfer_label(name: &str) -> String {
    let mut label: String = name.chars().filter(|c| !c.is_control()).collect();
    let trimmed = label.trim().to_string();
    label = if trimmed.is_empty() {
        "SSH key".to_string()
    } else {
        trimmed
    };
    while label.len() > MAX_LABEL_BYTES {
        label.pop();
    }
    label
}

fn unsupported_format() -> String {
    "This isn't an OpenSSH private key. Convert a copy first with: ssh-keygen -p -f <file>"
        .to_string()
}

fn dearmor(contents: &[u8]) -> Result<SecretBytes, String> {
    let text = std::str::from_utf8(contents).map_err(|_| unsupported_format())?;
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.len() < 3 || lines[0] != BEGIN || lines[lines.len() - 1] != END {
        return Err(unsupported_format());
    }
    let body = SecretBytes::concat(
        &lines[1..lines.len() - 1]
            .iter()
            .map(|line| line.as_bytes())
            .collect::<Vec<_>>(),
    );
    let decoded = STANDARD
        .decode(body.as_slice())
        .map_err(|_| "The key file is damaged.".to_string())?;
    let decoded = SecretBytes::new(decoded);
    if !decoded.as_slice().starts_with(MAGIC) {
        return Err(unsupported_format());
    }
    Ok(decoded)
}

struct Reader<'a> {
    bytes: &'a [u8],
}

impl<'a> Reader<'a> {
    fn damaged() -> String {
        "The key file is damaged.".to_string()
    }
    fn u32(&mut self) -> Result<u32, String> {
        if self.bytes.len() < 4 {
            return Err(Self::damaged());
        }
        let value =
            u32::from_be_bytes([self.bytes[0], self.bytes[1], self.bytes[2], self.bytes[3]]);
        self.bytes = &self.bytes[4..];
        Ok(value)
    }
    fn string(&mut self) -> Result<&'a [u8], String> {
        let len = self.u32()? as usize;
        if self.bytes.len() < len {
            return Err(Self::damaged());
        }
        let (value, rest) = self.bytes.split_at(len);
        self.bytes = rest;
        Ok(value)
    }
    fn text(&mut self) -> Result<&'a str, String> {
        std::str::from_utf8(self.string()?).map_err(|_| Self::damaged())
    }
    fn end(&self) -> Result<(), String> {
        if self.bytes.is_empty() {
            Ok(())
        } else {
            Err(Self::damaged())
        }
    }
}

/// Parses the unencrypted outer structure of an openssh-key-v1 blob.
pub fn inspect(binary: &[u8]) -> Result<KeySummary, String> {
    let mut reader = Reader {
        bytes: binary.strip_prefix(MAGIC).ok_or_else(unsupported_format)?,
    };
    let cipher = reader.text()?.to_string();
    let kdf = reader.text()?.to_string();
    let kdf_options = reader.string()?;
    if reader.u32()? != 1 {
        return Err("Files with more than one key are not supported.".to_string());
    }
    let public_key = reader.string()?;
    let private_block = reader.string()?;
    reader.end()?;

    let fingerprint = format!("SHA256:{}", STANDARD_NO_PAD.encode(sha256(public_key)));
    let mut public = Reader { bytes: public_key };
    let key_type = public.text()?.to_string();
    let mut problem = None;
    let algorithm = match key_type.as_str() {
        "ssh-ed25519" => {
            if public.string()?.len() != 32 {
                return Err(Reader::damaged());
            }
            "Ed25519".to_string()
        }
        "ssh-rsa" => {
            let _exponent = public.string()?;
            let modulus = public.string()?;
            let magnitude: Vec<u8> = modulus
                .iter()
                .copied()
                .skip_while(|byte| *byte == 0)
                .collect();
            let bits = magnitude
                .first()
                .map(|first| magnitude.len() * 8 - first.leading_zeros() as usize)
                .unwrap_or(0);
            if !(2048..=8192).contains(&bits) {
                problem = Some("The iPhone app supports RSA keys of 2048–8192 bits.".to_string());
            }
            format!("RSA {bits}")
        }
        other => {
            problem = Some(format!(
                "The iPhone app supports Ed25519 and RSA keys, not {other}."
            ));
            other.to_string()
        }
    };
    public.end().ok();

    let passphrase_protected = cipher != "none";
    if passphrase_protected {
        let supported_cipher =
            ["aes128-ctr", "aes192-ctr", "aes256-ctr"].contains(&cipher.as_str());
        let mut options = Reader { bytes: kdf_options };
        let kdf_ok = kdf == "bcrypt"
            && options
                .string()
                .map(|salt| (16..=64).contains(&salt.len()))
                .unwrap_or(false)
            && options
                .u32()
                .map(|rounds| (1..=1000).contains(&rounds))
                .unwrap_or(false)
            && options.end().is_ok();
        if !supported_cipher || !kdf_ok || private_block.is_empty() || private_block.len() % 16 != 0
        {
            problem.get_or_insert_with(|| {
                "This key's passphrase format isn't supported on iPhone. Re-save a copy with: ssh-keygen -p -a 100 -f <file>".to_string()
            });
        }
    } else if kdf != "none"
        || !kdf_options.is_empty()
        || private_block.is_empty()
        || private_block.len() % 8 != 0
    {
        return Err(Reader::damaged());
    }

    Ok(KeySummary {
        path: String::new(),
        name: String::new(),
        algorithm,
        fingerprint,
        passphrase_protected,
        problem,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    /// Creates a throwaway key with ssh-keygen in a private temporary folder.
    fn generate(kind: &str, bits: Option<&str>, passphrase: &str) -> (PathBuf, String) {
        let directory = std::env::temp_dir().join(format!("agents-ui-keytest-{}", hex_id()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("id_test");
        let mut command = Command::new("ssh-keygen");
        command
            .args(["-q", "-t", kind, "-N", passphrase, "-C", "test", "-f"])
            .arg(&path);
        if let Some(bits) = bits {
            command.args(["-b", bits]);
        }
        assert!(command.status().unwrap().success());
        let output = Command::new("ssh-keygen")
            .args(["-l", "-E", "sha256", "-f"])
            .arg(&path)
            .output()
            .unwrap();
        let line = String::from_utf8(output.stdout).unwrap();
        let fingerprint = line.split_whitespace().nth(1).unwrap().to_string();
        (path, fingerprint)
    }

    fn hex_id() -> String {
        super::super::crypto::random_array::<8>()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn cleanup(path: &Path) {
        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }

    #[test]
    fn ed25519_key_matches_ssh_keygen_fingerprint() {
        let (path, fingerprint) = generate("ed25519", None, "");
        let key = read_key_file(&path).unwrap();
        assert_eq!(key.summary.fingerprint, fingerprint);
        assert_eq!(key.summary.algorithm, "Ed25519");
        assert!(!key.summary.passphrase_protected);
        assert_eq!(key.summary.problem, None);
        cleanup(&path);
    }

    #[test]
    fn passphrase_protected_key_is_accepted_without_decrypting() {
        let (path, fingerprint) = generate("ed25519", None, "a test passphrase");
        let key = read_key_file(&path).unwrap();
        assert!(key.summary.passphrase_protected);
        assert_eq!(key.summary.fingerprint, fingerprint);
        assert_eq!(key.summary.problem, None);
        cleanup(&path);
    }

    #[test]
    fn rsa_key_reports_size() {
        let (path, fingerprint) = generate("rsa", Some("3072"), "");
        let key = read_key_file(&path).unwrap();
        assert_eq!(key.summary.algorithm, "RSA 3072");
        assert_eq!(key.summary.fingerprint, fingerprint);
        assert_eq!(key.summary.problem, None);
        cleanup(&path);
    }

    #[test]
    fn ecdsa_key_is_listed_with_a_problem() {
        let (path, _) = generate("ecdsa", None, "");
        let key = read_key_file(&path).unwrap();
        assert!(key.summary.problem.unwrap().contains("Ed25519 and RSA"));
        cleanup(&path);
    }

    #[test]
    fn non_openssh_files_are_rejected() {
        assert!(
            dearmor(b"-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n")
                .is_err()
        );
        assert!(dearmor(b"not a key").is_err());
    }

    #[test]
    fn labels_are_bounded_and_printable() {
        assert_eq!(transfer_label("id_ed25519"), "id_ed25519");
        assert_eq!(transfer_label("  \u{7}  "), "SSH key");
        assert!(transfer_label(&"é".repeat(100)).len() <= MAX_LABEL_BYTES);
    }

    #[test]
    fn relative_paths_are_refused() {
        assert!(resolve_path("id_ed25519").is_err());
        assert!(resolve_path("~/.ssh/id_ed25519").unwrap().is_absolute());
    }
}
