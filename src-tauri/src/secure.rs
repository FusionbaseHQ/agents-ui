use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use rand_core::{OsRng, RngCore};
use std::sync::{Mutex, OnceLock};
use tauri::AppHandle;

const KEYCHAIN_ACCOUNT: &str = "agents-ui-data-key-v1";
const ENC_PREFIX: &str = "enc:v1:";
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;
const KEY_LEN: usize = 32;

/// Overwrite sensitive bytes in memory using volatile writes so the compiler
/// cannot optimize the wipe away.
pub fn zeroize_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        // SAFETY: `b` is a valid mutable reference to an initialized `u8`.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

/// 32-byte key wrapper that wipes its memory on `Drop`.
pub struct ZeroizingKey([u8; KEY_LEN]);

impl ZeroizingKey {
    pub fn from_bytes(bytes: [u8; KEY_LEN]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; KEY_LEN] {
        &self.0
    }
}

impl Clone for ZeroizingKey {
    fn clone(&self) -> Self {
        Self(self.0)
    }
}

impl Drop for ZeroizingKey {
    fn drop(&mut self) {
        zeroize_bytes(&mut self.0);
    }
}

pub enum SecretContext {
    State,
    Recording,
    VncCredential,
}

impl SecretContext {
    fn aad(&self) -> &'static [u8] {
        match self {
            SecretContext::State => b"agents-ui/state/v1",
            SecretContext::Recording => b"agents-ui/recording/v1",
            SecretContext::VncCredential => b"agents-ui/vnc-credential/v1",
        }
    }
}

pub fn is_encrypted_value(value: &str) -> bool {
    value.trim_start().starts_with(ENC_PREFIX)
}

/// Returns true only if the value both has the `enc:v1:` prefix and contains a plausibly-sized
/// base64-encoded (nonce + ciphertext) blob.
///
/// This avoids triggering Keychain reads for plain text that happens to start with the prefix.
pub fn is_probably_encrypted_value(value: &str) -> bool {
    if !is_encrypted_value(value) {
        return false;
    }
    let trimmed = value.trim_start();
    let encoded = trimmed.strip_prefix(ENC_PREFIX).unwrap_or_default();
    let decoded = match BASE64.decode(encoded) {
        Ok(decoded) => decoded,
        Err(_) => return false,
    };
    // Nonce (12 bytes) + Poly1305 tag (16 bytes) at minimum.
    decoded.len() >= NONCE_LEN + TAG_LEN
}

enum MasterKeyCacheState {
    Uninitialized,
    Ready(ZeroizingKey),
    Error(String),
}

fn master_key_cache() -> &'static Mutex<MasterKeyCacheState> {
    static CACHE: OnceLock<Mutex<MasterKeyCacheState>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(MasterKeyCacheState::Uninitialized))
}

fn keychain_service(app: &AppHandle) -> String {
    let cfg = app.config();
    cfg.identifier.clone()
}

fn get_or_create_master_key_uncached(app: &AppHandle) -> Result<ZeroizingKey, String> {
    let service = keychain_service(app);
    let entry = keyring::Entry::new(&service, KEYCHAIN_ACCOUNT)
        .map_err(|e| format!("keychain init failed: {e}"))?;

    match entry.get_password() {
        Ok(mut encoded) => {
            let mut decoded = BASE64
                .decode(encoded.trim())
                .map_err(|e| format!("invalid keychain key encoding: {e}"))?;
            // SAFETY: wiping the ASCII base64 string bytes before drop.
            unsafe { zeroize_bytes(encoded.as_bytes_mut()) };
            if decoded.len() != KEY_LEN {
                zeroize_bytes(&mut decoded);
                return Err("invalid keychain key length".to_string());
            }
            let mut key = [0u8; KEY_LEN];
            key.copy_from_slice(&decoded);
            zeroize_bytes(&mut decoded);
            return Ok(ZeroizingKey::from_bytes(key));
        }
        Err(keyring::Error::NoEntry) => {}
        Err(e) => return Err(format!("keychain read failed: {e}")),
    }

    let mut key = [0u8; KEY_LEN];
    OsRng.fill_bytes(&mut key);
    let mut encoded = BASE64.encode(key);

    let set_res = entry
        .set_password(&encoded)
        .map_err(|e| format!("keychain write failed: {e}"));
    // SAFETY: wiping the ASCII base64 string bytes before drop.
    unsafe { zeroize_bytes(encoded.as_bytes_mut()) };
    if let Err(err) = set_res {
        zeroize_bytes(&mut key);
        return Err(err);
    }
    Ok(ZeroizingKey::from_bytes(key))
}

pub fn get_or_create_master_key(app: &AppHandle) -> Result<ZeroizingKey, String> {
    let cache = master_key_cache();
    let mut state = cache.lock().map_err(|_| "secure storage cache poisoned".to_string())?;
    match &*state {
        MasterKeyCacheState::Ready(key) => return Ok(key.clone()),
        MasterKeyCacheState::Error(err) => return Err(err.clone()),
        MasterKeyCacheState::Uninitialized => {}
    }

    match get_or_create_master_key_uncached(app) {
        Ok(key) => {
            let out = key.clone();
            *state = MasterKeyCacheState::Ready(key);
            Ok(out)
        }
        Err(err) => {
            // Cache the error to avoid repeated Keychain prompts/spam until the user explicitly retries.
            *state = MasterKeyCacheState::Error(err.clone());
            Err(err)
        }
    }
}

pub fn reset_master_key_cache() -> Result<(), String> {
    let cache = master_key_cache();
    let mut state = cache.lock().map_err(|_| "secure storage cache poisoned".to_string())?;
    *state = MasterKeyCacheState::Uninitialized;
    Ok(())
}

#[tauri::command]
pub fn prepare_secure_storage(app: AppHandle) -> Result<(), String> {
    let _ = get_or_create_master_key(&app)?;
    Ok(())
}

#[tauri::command]
pub fn reset_secure_storage() -> Result<(), String> {
    reset_master_key_cache()
}

pub fn encrypt_string_with_key(
    key: &[u8; KEY_LEN],
    context: SecretContext,
    plaintext: &str,
) -> Result<String, String> {
    let cipher = ChaCha20Poly1305::new(Key::from_slice(key));
    let mut nonce_bytes = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce_bytes);

    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: plaintext.as_bytes(),
                aad: context.aad(),
            },
        )
        .map_err(|e| format!("encrypt failed: {e}"))?;

    let mut blob = Vec::with_capacity(NONCE_LEN + ciphertext.len());
    blob.extend_from_slice(&nonce_bytes);
    blob.extend_from_slice(&ciphertext);
    Ok(format!("{ENC_PREFIX}{}", BASE64.encode(blob)))
}

pub fn decrypt_string_with_key(
    key: &[u8; KEY_LEN],
    context: SecretContext,
    value: &str,
) -> Result<String, String> {
    let trimmed = value.trim_start();
    if !trimmed.starts_with(ENC_PREFIX) {
        return Ok(value.to_string());
    }

    let encoded = trimmed.strip_prefix(ENC_PREFIX).unwrap_or_default();
    let decoded = BASE64
        .decode(encoded)
        .map_err(|e| format!("decrypt failed: malformed encrypted payload ({e})"))?;
    if decoded.len() < NONCE_LEN + TAG_LEN {
        return Err("decrypt failed: truncated encrypted payload".to_string());
    }
    let (nonce_bytes, ciphertext) = decoded.split_at(NONCE_LEN);

    let cipher = ChaCha20Poly1305::new(Key::from_slice(key));
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(nonce_bytes),
            Payload {
                msg: ciphertext,
                aad: context.aad(),
            },
        )
        .map_err(|e| format!("decrypt failed: {e}"))?;

    String::from_utf8(plaintext).map_err(|e| format!("decrypt failed (utf8): {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_encrypt_decrypt_and_aad_separation() {
        let key = [0x42u8; KEY_LEN];
        let ct = encrypt_string_with_key(&key, SecretContext::State, "SECRET=123").unwrap();
        assert!(is_probably_encrypted_value(&ct));
        assert_eq!(
            decrypt_string_with_key(&key, SecretContext::State, &ct).unwrap(),
            "SECRET=123"
        );
        // Wrong AAD context must fail authentication.
        assert!(decrypt_string_with_key(&key, SecretContext::Recording, &ct).is_err());
    }

    #[test]
    fn decrypt_fails_closed_on_malformed_or_truncated_enc_prefix() {
        let key = [0x11u8; KEY_LEN];
        assert!(decrypt_string_with_key(&key, SecretContext::State, "enc:v1:!!!not-base64!!!").is_err());
        assert!(decrypt_string_with_key(&key, SecretContext::State, "enc:v1:AAAA").is_err());
        // Non-prefixed plaintext passes through untouched.
        assert_eq!(
            decrypt_string_with_key(&key, SecretContext::State, "FOO=bar").unwrap(),
            "FOO=bar"
        );
    }

    #[test]
    fn zeroize_bytes_wipes_buffer() {
        let mut buf = [0xABu8; KEY_LEN];
        zeroize_bytes(&mut buf);
        assert_eq!(buf, [0u8; KEY_LEN]);
    }
}
