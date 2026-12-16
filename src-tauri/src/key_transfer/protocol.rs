//! Wire format for sending an SSH key to the iPhone app (version 1).
//! The spec, with test vectors, is in docs/IPHONE_KEY_TRANSFER.md.
//!
//! Pairing code (QR 1):  "AUIK1S:" + base64url(
//!     0x01 version | 0x01 type | session id (16) | secret (32) | salt (16)
//!     | PBKDF2 iterations (u32 BE) | created at, Unix seconds (u64 BE) | lifetime seconds (u16 BE))
//! Key codes (QR 2..n):  "AUIK1K:" + base64url(
//!     0x01 version | 0x02 type | session id (16) | nonce (12) | index (u8) | count (u8) | chunk)
//!     The nonce identifies one encryption, so codes from a re-encryption
//!     (after a mistyped phone code) are never combined with older ones.
//! The chunks, joined in index order, form the envelope:
//!     0x01 version | session id (16) | nonce (12) | ChaCha20-Poly1305 ciphertext + tag
//! with associated data "AUIK1" || session id, over the plaintext:
//!     0x01 version | label length (u16 BE) | label (UTF-8) | key length (u32 BE) | openssh-key-v1 bytes
//! Encryption key:
//!     password key = PBKDF2-HMAC-SHA256(NFC password, salt, iterations, 32)
//!     key = HKDF-SHA256(ikm = password key || secret || phone code (10 ASCII),
//!                       salt = session id, info = "agents-ui key transfer v1", 32)

use super::crypto::{hkdf_sha256, seal, wipe, SecretBytes};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;

pub const SESSION_PREFIX: &str = "AUIK1S:";
pub const FRAME_PREFIX: &str = "AUIK1K:";
const VERSION: u8 = 1;
const TYPE_SESSION: u8 = 1;
const TYPE_FRAME: u8 = 2;
const HKDF_INFO: &[u8] = b"agents-ui key transfer v1";
const AAD_LABEL: &[u8] = b"AUIK1";
pub const CODE_LENGTH: usize = 10;
/// Crockford base32: no I, L, O or U, so the code is easy to read and type.
const CODE_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// Small chunks keep each code at a size phone cameras read reliably from a screen.
const FRAME_CHUNK_BYTES: usize = 360;
const MAX_FRAMES: usize = 32;

pub struct SessionParams<'a> {
    pub id: &'a [u8; 16],
    pub secret: &'a [u8],
    pub salt: &'a [u8; 16],
    pub iterations: u32,
    pub created_at: u64,
    pub lifetime_secs: u16,
}

/// The pairing code text. It contains the session secret: wipe it after use.
pub fn session_text(params: &SessionParams) -> String {
    let mut payload = SecretBytes::concat(&[
        &[VERSION, TYPE_SESSION],
        params.id,
        params.secret,
        params.salt,
        &params.iterations.to_be_bytes(),
        &params.created_at.to_be_bytes(),
        &params.lifetime_secs.to_be_bytes(),
    ]);
    let text = format!(
        "{SESSION_PREFIX}{}",
        URL_SAFE_NO_PAD.encode(payload.as_slice())
    );
    wipe(payload.as_mut_slice());
    text
}

/// Normalizes the code shown on the iPhone: case-insensitive, ignores spaces
/// and dashes, and reads O as 0 and I/L as 1.
pub fn normalize_code(input: &str) -> Result<SecretBytes, String> {
    let invalid = || "Enter the 10-character code shown on your iPhone.".to_string();
    let mut code = Vec::with_capacity(CODE_LENGTH);
    for character in input.chars() {
        if matches!(character, ' ' | '-' | '\t') {
            continue;
        }
        let upper = match character.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            other => other,
        };
        if !upper.is_ascii() || !CODE_ALPHABET.contains(&(upper as u8)) || code.len() == CODE_LENGTH
        {
            wipe(&mut code);
            return Err(invalid());
        }
        code.push(upper as u8);
    }
    if code.len() != CODE_LENGTH {
        wipe(&mut code);
        return Err(invalid());
    }
    Ok(SecretBytes::new(code))
}

pub fn derive_key(
    password_key: &[u8],
    secret: &[u8],
    code: &[u8],
    session_id: &[u8; 16],
) -> Result<SecretBytes, String> {
    let ikm = SecretBytes::concat(&[password_key, secret, code]);
    hkdf_sha256(ikm.as_slice(), session_id, HKDF_INFO, 32)
}

/// Encrypts the key and splits it into the key-code texts.
pub fn key_frames(
    transfer_key: &[u8],
    session_id: &[u8; 16],
    nonce: &[u8; 12],
    label: &str,
    key_binary: &[u8],
) -> Result<Vec<String>, String> {
    let label_bytes = label.as_bytes();
    if label_bytes.len() > u16::MAX as usize || key_binary.len() > u32::MAX as usize {
        return Err("The key is too large to send.".to_string());
    }
    let plaintext = SecretBytes::concat(&[
        &[VERSION],
        &(label_bytes.len() as u16).to_be_bytes(),
        label_bytes,
        &(key_binary.len() as u32).to_be_bytes(),
        key_binary,
    ]);
    let aad = [AAD_LABEL, session_id.as_slice()].concat();
    let ciphertext = seal(transfer_key, nonce, plaintext.as_slice(), &aad)?;
    let envelope = [&[VERSION][..], session_id, nonce, &ciphertext].concat();
    let count = envelope.len().div_ceil(FRAME_CHUNK_BYTES);
    if count > MAX_FRAMES {
        return Err("The key is too large to send as QR codes.".to_string());
    }
    Ok(envelope
        .chunks(FRAME_CHUNK_BYTES)
        .enumerate()
        .map(|(index, chunk)| {
            let frame = [
                &[VERSION, TYPE_FRAME][..],
                session_id,
                nonce,
                &[index as u8, count as u8],
                chunk,
            ]
            .concat();
            format!("{FRAME_PREFIX}{}", URL_SAFE_NO_PAD.encode(frame))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::super::crypto::{open, pbkdf2_sha256};
    use super::*;

    fn decode(text: &str, prefix: &str) -> Vec<u8> {
        URL_SAFE_NO_PAD
            .decode(text.strip_prefix(prefix).unwrap())
            .unwrap()
    }

    #[test]
    fn code_normalization() {
        assert_eq!(
            normalize_code("7k2m9-qxp4d").unwrap().as_slice(),
            b"7K2M9QXP4D"
        );
        assert_eq!(
            normalize_code(" OIL23 45678 ").unwrap().as_slice(),
            b"0112345678"
        );
        assert!(normalize_code("7K2M9QXP4").is_err());
        assert!(normalize_code("7K2M9QXP4DD").is_err());
        assert!(normalize_code("7K2M9QXP4U").is_err());
        assert!(normalize_code("7K2M9QXP4Ä").is_err());
    }

    #[test]
    fn session_layout() {
        let params = SessionParams {
            id: &[1; 16],
            secret: &[2; 32],
            salt: &[3; 16],
            iterations: 600_000,
            created_at: 1_800_000_000,
            lifetime_secs: 180,
        };
        let bytes = decode(&session_text(&params), SESSION_PREFIX);
        assert_eq!(bytes.len(), 80);
        assert_eq!(&bytes[..2], &[1, 1]);
        assert_eq!(&bytes[66..70], &600_000u32.to_be_bytes());
        assert_eq!(&bytes[78..], &180u16.to_be_bytes());
    }

    #[test]
    fn frames_reassemble_and_decrypt() {
        let key = [5u8; 32];
        let id = [6u8; 16];
        let nonce = [7u8; 12];
        let secret_key: Vec<u8> = (0..2000u32).map(|i| (i % 251) as u8).collect();
        let frames = key_frames(&key, &id, &nonce, "id_rsa", &secret_key).unwrap();
        assert!(frames.len() > 1);
        let mut envelope = Vec::new();
        for (index, frame) in frames.iter().enumerate() {
            let bytes = decode(frame, FRAME_PREFIX);
            assert_eq!(&bytes[..2], &[1, 2]);
            assert_eq!(&bytes[2..18], &id);
            assert_eq!(&bytes[18..30], &nonce);
            assert_eq!(bytes[30] as usize, index);
            assert_eq!(bytes[31] as usize, frames.len());
            envelope.extend_from_slice(&bytes[32..]);
        }
        assert_eq!(envelope[0], 1);
        assert_eq!(&envelope[1..17], &id);
        let aad = [AAD_LABEL, &id].concat();
        let plaintext = open(
            &key,
            envelope[17..29].try_into().unwrap(),
            &envelope[29..],
            &aad,
        )
        .unwrap();
        assert_eq!(&plaintext[..3], &[1, 0, 6]);
        assert_eq!(&plaintext[3..9], b"id_rsa");
        assert_eq!(&plaintext[13..], secret_key.as_slice());
    }

    /// Fixed inputs whose outputs the iPhone app's tests decrypt
    /// (KeyTransferTests.testDecryptsMacVector). Regenerate both together.
    #[test]
    fn cross_platform_vector() {
        let id: [u8; 16] = core::array::from_fn(|i| 0xa0 + i as u8);
        let secret: Vec<u8> = (0x20..0x40).collect();
        let salt: [u8; 16] = core::array::from_fn(|i| i as u8);
        let nonce: [u8; 12] = core::array::from_fn(|i| 0xc0 + i as u8);
        let key_binary: Vec<u8> = (0..100).collect();
        let session = session_text(&SessionParams {
            id: &id,
            secret: &secret,
            salt: &salt,
            iterations: 100_000,
            created_at: 1_800_000_000,
            lifetime_secs: 180,
        });
        let password_key = pbkdf2_sha256(
            "correct horse battery staple".as_bytes(),
            &salt,
            100_000,
            32,
        )
        .unwrap();
        let code = normalize_code("7K2M9-QXP4D").unwrap();
        let transfer_key =
            derive_key(password_key.as_slice(), &secret, code.as_slice(), &id).unwrap();
        let frames = key_frames(
            transfer_key.as_slice(),
            &id,
            &nonce,
            "id_ed25519",
            &key_binary,
        )
        .unwrap();
        assert_eq!(session, EXPECTED_SESSION);
        assert_eq!(frames, [EXPECTED_FRAME]);
    }

    const EXPECTED_SESSION: &str =
        "AUIK1S:AQGgoaKjpKWmp6ipqqusra6vICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8AAQIDBAUGBwgJCgsMDQ4PAAGGoAAAAABrSdIAALQ";
    const EXPECTED_FRAME: &str =
        "AUIK1K:AQKgoaKjpKWmp6ipqqusra6vwMHCw8TFxsfIycrLAAEBoKGio6SlpqeoqaqrrK2ur8DBwsPExcbHyMnKy-lyYwxMg6yZtqTkgT2RGs1saSi_RuvX4SAr5kwNo6xYUCDmg2gqAGUMCaNdy9PqjuRQiA3lNCGcSk47mXQwfGGQmitxge3PCbYJ6zK5CmfbdUFJu95Y7KJTne3r5R3VzviMqEJ8VjpRhANn6ACm100O8paPv-4IC2xVNeLZgs05yah7-74";
}
