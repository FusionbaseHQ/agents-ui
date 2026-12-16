//! Cryptographic primitives for sending an SSH key to the iPhone app.
//!
//! PBKDF2, HMAC and SHA-256 come from Apple's CommonCrypto, which is part of
//! macOS itself (libSystem), so this feature adds no third-party code. The
//! authenticated encryption is the app's existing ChaCha20-Poly1305
//! dependency and randomness comes from the operating system generator.

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use rand_core::{OsRng, RngCore};
use std::ffi::{c_char, c_void};
use std::sync::atomic::{compiler_fence, Ordering};

mod common_crypto {
    use std::ffi::{c_char, c_void};

    /// `kCCPBKDF2` from `CommonKeyDerivation.h`.
    pub const PBKDF2: u32 = 2;
    /// `kCCPRFHmacAlgSHA256` from `CommonKeyDerivation.h`.
    pub const PRF_HMAC_SHA256: u32 = 3;
    /// `kCCHmacAlgSHA256` from `CommonHMAC.h`.
    pub const HMAC_SHA256: u32 = 2;
    /// `kCCSuccess` from `CommonCryptoError.h`.
    pub const SUCCESS: i32 = 0;

    // CommonCrypto lives in libSystem, which every macOS binary already links.
    extern "C" {
        pub fn CCKeyDerivationPBKDF(
            algorithm: u32,
            password: *const c_char,
            password_len: usize,
            salt: *const u8,
            salt_len: usize,
            prf: u32,
            rounds: u32,
            derived_key: *mut u8,
            derived_key_len: usize,
        ) -> i32;
        pub fn CCHmac(
            algorithm: u32,
            key: *const c_void,
            key_length: usize,
            data: *const c_void,
            data_length: usize,
            mac_out: *mut c_void,
        );
        pub fn CC_SHA256(data: *const c_void, len: u32, md: *mut u8) -> *mut u8;
    }
}

/// Overwrites a buffer with zeros in a way the compiler may not remove.
pub fn wipe(bytes: &mut [u8]) {
    for byte in bytes.iter_mut() {
        // SAFETY: `byte` is a valid, exclusive reference into the slice.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    compiler_fence(Ordering::SeqCst);
}

/// Consumes a string and wipes its bytes. `into_bytes` reuses the allocation.
pub fn wipe_string(value: String) {
    let mut bytes = value.into_bytes();
    wipe(&mut bytes);
}

/// Secret bytes that are wiped when dropped. Constructed at their final size
/// so no reallocation leaves an unwiped copy behind.
pub struct SecretBytes(Vec<u8>);

impl SecretBytes {
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(bytes)
    }
    pub fn zeroed(len: usize) -> Self {
        Self(vec![0; len])
    }
    pub fn random(len: usize) -> Self {
        let mut value = Self::zeroed(len);
        OsRng.fill_bytes(&mut value.0);
        value
    }
    /// Concatenates parts into one exactly-sized secret buffer.
    pub fn concat(parts: &[&[u8]]) -> Self {
        let mut out = Vec::with_capacity(parts.iter().map(|part| part.len()).sum());
        for part in parts {
            out.extend_from_slice(part);
        }
        Self(out)
    }
    pub fn as_slice(&self) -> &[u8] {
        &self.0
    }
    pub fn as_mut_slice(&mut self) -> &mut [u8] {
        &mut self.0
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
}

impl Drop for SecretBytes {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

pub fn random_array<const N: usize>() -> [u8; N] {
    let mut value = [0u8; N];
    OsRng.fill_bytes(&mut value);
    value
}

/// PBKDF2-HMAC-SHA256 (RFC 8018).
pub fn pbkdf2_sha256(
    password: &[u8],
    salt: &[u8],
    rounds: u32,
    len: usize,
) -> Result<SecretBytes, String> {
    if password.is_empty() || salt.is_empty() || rounds == 0 || len == 0 {
        return Err("Invalid key derivation parameters.".to_string());
    }
    let mut out = SecretBytes::zeroed(len);
    // SAFETY: every pointer/length pair describes a live buffer of that length.
    let status = unsafe {
        common_crypto::CCKeyDerivationPBKDF(
            common_crypto::PBKDF2,
            password.as_ptr() as *const c_char,
            password.len(),
            salt.as_ptr(),
            salt.len(),
            common_crypto::PRF_HMAC_SHA256,
            rounds,
            out.as_mut_slice().as_mut_ptr(),
            len,
        )
    };
    if status != common_crypto::SUCCESS {
        return Err("The password could not be processed.".to_string());
    }
    Ok(out)
}

/// HMAC-SHA256 (RFC 2104).
pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    // SAFETY: input pointers/lengths describe live slices; `out` holds 32 bytes.
    unsafe {
        common_crypto::CCHmac(
            common_crypto::HMAC_SHA256,
            key.as_ptr() as *const c_void,
            key.len(),
            data.as_ptr() as *const c_void,
            data.len(),
            out.as_mut_ptr() as *mut c_void,
        );
    }
    out
}

/// HKDF-SHA256 extract-and-expand (RFC 5869).
pub fn hkdf_sha256(
    ikm: &[u8],
    salt: &[u8],
    info: &[u8],
    len: usize,
) -> Result<SecretBytes, String> {
    if len == 0 || len > 255 * 32 {
        return Err("Invalid key derivation length.".to_string());
    }
    let mut prk = hmac_sha256(salt, ikm);
    let mut okm = Vec::with_capacity(len);
    let mut previous = [0u8; 32];
    let mut previous_len = 0;
    let mut counter: u8 = 1;
    while okm.len() < len {
        let mut block = SecretBytes::concat(&[&previous[..previous_len], info, &[counter]]);
        let mut t = hmac_sha256(&prk, block.as_slice());
        wipe(block.as_mut_slice());
        let take = (len - okm.len()).min(32);
        okm.extend_from_slice(&t[..take]);
        previous = t;
        previous_len = 32;
        wipe(&mut t);
        counter = counter.wrapping_add(1);
    }
    wipe(&mut prk);
    wipe(&mut previous);
    Ok(SecretBytes::new(okm))
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    assert!(data.len() <= u32::MAX as usize, "SHA-256 input too large");
    let mut out = [0u8; 32];
    // SAFETY: `data` is a live slice and `out` holds the 32-byte digest.
    unsafe {
        common_crypto::CC_SHA256(
            data.as_ptr() as *const c_void,
            data.len() as u32,
            out.as_mut_ptr(),
        );
    }
    out
}

/// ChaCha20-Poly1305 (RFC 8439). Returns ciphertext followed by the 16-byte tag.
pub fn seal(key: &[u8], nonce: &[u8; 12], plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    if key.len() != 32 {
        return Err("Invalid encryption key.".to_string());
    }
    let cipher = ChaCha20Poly1305::new(Key::from_slice(key));
    cipher
        .encrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| "The key could not be encrypted.".to_string())
}

#[cfg(test)]
pub fn open(
    key: &[u8],
    nonce: &[u8; 12],
    ciphertext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, String> {
    let cipher = ChaCha20Poly1305::new(Key::from_slice(key));
    cipher
        .decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| "decryption failed".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn pbkdf2_matches_rfc7914_vector() {
        let derived = pbkdf2_sha256(b"passwd", b"salt", 1, 64).unwrap();
        assert_eq!(
            hex(derived.as_slice()),
            "55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783"
        );
    }

    #[test]
    fn hkdf_matches_rfc5869_test_case_1() {
        let ikm = [0x0b; 22];
        let salt: Vec<u8> = (0x00..=0x0c).collect();
        let info: Vec<u8> = (0xf0..=0xf9).collect();
        let okm = hkdf_sha256(&ikm, &salt, &info, 42).unwrap();
        assert_eq!(
            hex(okm.as_slice()),
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
        );
    }

    #[test]
    fn sha256_matches_known_digest() {
        assert_eq!(
            hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn seal_round_trips_and_rejects_tampering() {
        let key = [7u8; 32];
        let nonce = [9u8; 12];
        let mut sealed = seal(&key, &nonce, b"secret", b"aad").unwrap();
        assert_eq!(open(&key, &nonce, &sealed, b"aad").unwrap(), b"secret");
        assert!(open(&key, &nonce, &sealed, b"other").is_err());
        sealed[0] ^= 1;
        assert!(open(&key, &nonce, &sealed, b"aad").is_err());
    }

    #[test]
    fn wipe_clears_buffers() {
        let mut bytes = vec![1u8, 2, 3];
        wipe(&mut bytes);
        assert_eq!(bytes, vec![0, 0, 0]);
    }
}
