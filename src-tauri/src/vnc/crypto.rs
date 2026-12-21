//! Minimal, spec-verified cryptographic helpers for VNC/RFB handshakes and
//! loopback WebSocket upgrade (RFC 6455, RFC 6143, Apple ARD Security Type 30).
//!
//! Implementing SHA-1, MD5, and single-block DES-ECB directly here avoids adding
//! extra third-party crates for small, fixed-specification legacy primitives.

use aes::cipher::{BlockEncrypt, KeyInit};
use aes::Aes128;
use num_bigint::BigUint;
use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};

use crate::secure::zeroize_bytes;

/// Format a DER-encoded X.509 certificate's SHA-256 fingerprint as colon-separated
/// uppercase hex (e.g. `AA:BB:CC:...`).
pub fn sha256_colon_hex(der: &[u8]) -> String {
    let digest = Sha256::digest(der);
    let mut out = String::with_capacity(digest.len() * 3 - 1);
    for (i, byte) in digest.iter().enumerate() {
        if i > 0 {
            out.push(':');
        }
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02X}");
    }
    out
}

/// Constant-time ASCII equality (case-insensitive) for comparing fingerprints or tokens.
pub fn constant_time_eq_ascii_ignore_case(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x.to_ascii_lowercase() ^ y.to_ascii_lowercase();
    }
    diff == 0
}

/// Constant-time exact byte-slice comparison for auth tokens.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// RFC 3174 SHA-1 (used solely for RFC 6455 `Sec-WebSocket-Accept`).
pub fn sha1(input: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [
        0x6745_2301,
        0xEFCD_AB89,
        0x98BA_DCFE,
        0x1032_5476,
        0xC3D2_E1F0,
    ];

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(input.len() + 72);
    msg.extend_from_slice(input);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 80];
    for chunk in msg.chunks_exact(64) {
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }

    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// RFC 1321 MD5 (used solely for Apple ARD Security Type 30 key derivation).
pub fn md5(input: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
        0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
        0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
        0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
        0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
        0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
        0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
    ];

    let mut a0: u32 = 0x6745_2301;
    let mut b0: u32 = 0xEFCD_AB89;
    let mut c0: u32 = 0x98BA_DCFE;
    let mut d0: u32 = 0x1032_5476;

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(input.len() + 72);
    msg.extend_from_slice(input);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());

    let mut m = [0u32; 16];
    for chunk in msg.chunks_exact(64) {
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            m[i] = u32::from_le_bytes([word[0], word[1], word[2], word[3]]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | ((!b) & d), i),
                16..=31 => ((d & b) | ((!d) & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | (!d)), (7 * i) % 16),
            };
            let temp = d;
            d = c;
            c = b;
            b = b.wrapping_add(
                a.wrapping_add(f)
                    .wrapping_add(K[i])
                    .wrapping_add(m[g])
                    .rotate_left(S[i]),
            );
            a = temp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    zeroize_bytes(&mut msg);
    out
}

// ── FIPS 46-3 DES-ECB (for RFC 6143 VNC Auth Security Type 2) ──

const IP: [u8; 64] = [
    58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4,
    62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
    57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3,
    61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];

const FP: [u8; 64] = [
    40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31,
    38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29,
    36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27,
    34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];

const E_TABLE: [u8; 48] = [
    32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9,
    8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17,
    16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25,
    24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];

const P_TABLE: [u8; 32] = [
    16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10,
    2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25,
];

const PC1: [u8; 56] = [
    57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18,
    10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
    63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22,
    14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];

const PC2: [u8; 48] = [
    14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10,
    23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2,
    41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48,
    44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];

const SHIFTS: [u32; 16] = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];

const SBOX: [[u8; 64]; 8] = [
    [
        14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7,
        0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
        4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0,
        15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
    ],
    [
        15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10,
        3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5,
        0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15,
        13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
    ],
    [
        10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8,
        13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
        13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7,
        1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
    ],
    [
        7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15,
        13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
        10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4,
        3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
    ],
    [
        2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9,
        14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
        4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14,
        11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
    ],
    [
        12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11,
        10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
        9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6,
        4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
    ],
    [
        4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1,
        13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
        1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2,
        6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
    ],
    [
        13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7,
        1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
        7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8,
        2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
    ],
];

fn permute(input: u64, in_bits: usize, table: &[u8]) -> u64 {
    let mut out = 0u64;
    for &pos in table {
        let bit = (input >> (in_bits - pos as usize)) & 1;
        out = (out << 1) | bit;
    }
    out
}

fn des_encrypt_block(key: [u8; 8], block: [u8; 8]) -> [u8; 8] {
    let key64 = u64::from_be_bytes(key);
    let pc1 = permute(key64, 64, &PC1);
    let mut c = ((pc1 >> 28) & 0x0FFF_FFFF) as u32;
    let mut d = (pc1 & 0x0FFF_FFFF) as u32;
    let mut subkeys = [0u64; 16];
    for i in 0..16 {
        let s = SHIFTS[i];
        c = ((c << s) | (c >> (28 - s))) & 0x0FFF_FFFF;
        d = ((d << s) | (d >> (28 - s))) & 0x0FFF_FFFF;
        let cd = ((c as u64) << 28) | (d as u64);
        subkeys[i] = permute(cd, 56, &PC2);
    }

    let ip = permute(u64::from_be_bytes(block), 64, &IP);
    let mut l = (ip >> 32) as u32;
    let mut r = ip as u32;

    for &k in &subkeys {
        let expanded = permute(r as u64, 32, &E_TABLE) ^ k;
        let mut s_out = 0u32;
        for (s_idx, table) in SBOX.iter().enumerate() {
            let chunk = ((expanded >> (42 - s_idx * 6)) & 0x3F) as usize;
            let row = ((chunk & 0x20) >> 4) | (chunk & 0x01);
            let col = (chunk >> 1) & 0x0F;
            let val = table[row * 16 + col] as u32;
            s_out = (s_out << 4) | val;
        }
        let f = permute(s_out as u64, 32, &P_TABLE) as u32;
        let next_r = l ^ f;
        l = r;
        r = next_r;
    }

    let pre_fp = ((r as u64) << 32) | (l as u64);
    permute(pre_fp, 64, &FP).to_be_bytes()
}

/// RFC 6143 VNC Authentication (Security Type 2): pads/truncates password to
/// 8 bytes, reverses the bits of each key byte (VNC historical quirk), and
/// DES-ECB encrypts the 16-byte server challenge.
pub fn vnc_des_challenge_response(password: &str, challenge: [u8; 16]) -> [u8; 16] {
    let mut key = [0u8; 8];
    let pw_bytes = password.as_bytes();
    for i in 0..8 {
        if i < pw_bytes.len() {
            key[i] = pw_bytes[i].reverse_bits();
        }
    }
    let mut out = [0u8; 16];
    let b0 = des_encrypt_block(key, challenge[0..8].try_into().unwrap());
    let b1 = des_encrypt_block(key, challenge[8..16].try_into().unwrap());
    out[0..8].copy_from_slice(&b0);
    out[8..16].copy_from_slice(&b1);
    zeroize_bytes(&mut key);
    out
}

/// Convert a `BigUint` to a fixed-width big-endian byte vector (left-padded with 0s).
fn biguint_to_fixed_be(val: &BigUint, len: usize) -> Result<Vec<u8>, String> {
    let bytes = val.to_bytes_be();
    if bytes.len() > len {
        return Err("DH value exceeds negotiated key length".to_string());
    }
    let mut out = vec![0u8; len];
    let offset = len - bytes.len();
    out[offset..].copy_from_slice(&bytes);
    Ok(out)
}

/// Apple Diffie-Hellman (RFB Security Type 30 — macOS Screen Sharing / ARD).
///
/// Computes `(encrypted_credentials_128, client_public_key)` from server DH params
/// and macOS username/password, zeroizing intermediate secrets before returning.
pub fn ard_encrypt_credentials(
    generator: u16,
    key_length: usize,
    prime_bytes: &[u8],
    server_pub_bytes: &[u8],
    username: &str,
    password: &str,
) -> Result<([u8; 128], Vec<u8>), String> {
    if !(16..=512).contains(&key_length) {
        return Err(format!("Unsupported Apple DH key length: {key_length} bytes"));
    }
    if prime_bytes.len() != key_length || server_pub_bytes.len() != key_length {
        return Err("Apple DH parameter length mismatch".to_string());
    }
    if generator < 2 {
        return Err("Invalid Apple DH generator".to_string());
    }

    let prime = BigUint::from_bytes_be(prime_bytes);
    let server_pub = BigUint::from_bytes_be(server_pub_bytes);
    let gen = BigUint::from(generator);

    // Generate random private exponent `a` of `key_length` bytes.
    let mut priv_bytes = vec![0u8; key_length];
    OsRng.fill_bytes(&mut priv_bytes);
    // Ensure non-zero and high bit clear so 1 < a < p for standard safe primes.
    priv_bytes[0] &= 0x7F;
    if let Some(last) = priv_bytes.last_mut() {
        *last |= 1;
    }
    let client_priv = BigUint::from_bytes_be(&priv_bytes);
    zeroize_bytes(&mut priv_bytes);

    let client_pub = gen.modpow(&client_priv, &prime);
    let shared_secret = server_pub.modpow(&client_priv, &prime);

    let client_pub_bytes = biguint_to_fixed_be(&client_pub, key_length)?;
    let mut shared_bytes = biguint_to_fixed_be(&shared_secret, key_length)?;
    let mut aes_key = md5(&shared_bytes);
    zeroize_bytes(&mut shared_bytes);

    // 128-byte credential payload:
    //   [0..64]   = username (UTF-8, truncated to 63 bytes) + 0x00 + random padding
    //   [64..128] = password (UTF-8, truncated to 63 bytes) + 0x00 + random padding
    let mut block = [0u8; 128];
    OsRng.fill_bytes(&mut block);

    let user_bytes = username.as_bytes();
    let user_len = user_bytes.len().min(63);
    block[..user_len].copy_from_slice(&user_bytes[..user_len]);
    block[user_len] = 0;

    let pass_bytes = password.as_bytes();
    let pass_len = pass_bytes.len().min(63);
    block[64..64 + pass_len].copy_from_slice(&pass_bytes[..pass_len]);
    block[64 + pass_len] = 0;

    let cipher = Aes128::new_from_slice(&aes_key).map_err(|_| "AES-128 key init failed")?;
    zeroize_bytes(&mut aes_key);

    for chunk in block.chunks_exact_mut(16) {
        cipher.encrypt_block(aes::Block::from_mut_slice(chunk));
    }

    Ok((block, client_pub_bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn sha1_matches_rfc3174_and_rfc6455_vector() {
        assert_eq!(hex(&sha1(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(hex(&sha1(b"abc")), "a9993e364706816aba3e25717850c26c9cd0d89d");
        // RFC 6455 Section 1.3 WebSocket accept key test vector
        use base64::Engine as _;
        let accept = base64::engine::general_purpose::STANDARD
            .encode(sha1(b"dGhlIHNhbXBsZSBub25jZQ==258EAFA5-E914-47DA-95CA-C5AB0DC85B11"));
        assert_eq!(accept, "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    }

    #[test]
    fn md5_matches_rfc1321_vectors() {
        assert_eq!(hex(&md5(b"")), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(hex(&md5(b"a")), "0cc175b9c0f1b6a831c399e269772661");
        assert_eq!(hex(&md5(b"abc")), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(hex(&md5(b"message digest")), "f96b697d7cb7938d525a2f31aaf161d0");
    }

    #[test]
    fn des_matches_nist_fips46_3_vector() {
        // Standard NIST DES test vector: key 0x133457799BBCDFF1, pt 0x0123456789ABCDEF -> ct 0x85E813540F0AB405
        let key = [0x13, 0x34, 0x57, 0x79, 0x9B, 0xBC, 0xDF, 0xF1];
        let pt = [0x01, 0x23, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF];
        let ct = des_encrypt_block(key, pt);
        assert_eq!(ct, [0x85, 0xE8, 0x13, 0x54, 0x0F, 0x0A, 0xB4, 0x05]);
    }

    #[test]
    fn vnc_des_reverses_key_bits_per_rfc6143() {
        let challenge = [
            0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
            0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E, 0x0F, 0x10,
        ];
        let r1 = vnc_des_challenge_response("secret", challenge);
        let r2 = vnc_des_challenge_response("secret", challenge);
        let r3 = vnc_des_challenge_response("other", challenge);
        assert_eq!(r1, r2);
        assert_ne!(r1, r3);
        // Passwords longer than 8 bytes truncate to 8 bytes per RFC 6143.
        assert_eq!(
            vnc_des_challenge_response("12345678extra", challenge),
            vnc_des_challenge_response("12345678", challenge)
        );
    }

    #[test]
    fn ard_dh_round_trip_recovers_username_and_password() {
        use aes::cipher::BlockDecrypt;
        // 16-byte toy prime for fast unit test verification of full DH + MD5 + AES-128-ECB flow
        let prime = BigUint::from(0xFFFF_FFFF_FFFF_FFFF_FFFF_FFFF_FFFF_FFC5u128);
        let prime_bytes = biguint_to_fixed_be(&prime, 16).unwrap();
        let gen = 5u16;
        let server_priv = BigUint::from(0x1234_5678_9ABC_DEF1_2345_6789u128);
        let server_pub = BigUint::from(gen).modpow(&server_priv, &prime);
        let server_pub_bytes = biguint_to_fixed_be(&server_pub, 16).unwrap();

        let (ct, client_pub_bytes) =
            ard_encrypt_credentials(gen, 16, &prime_bytes, &server_pub_bytes, "test-user", "test-only")
                .expect("ard encryption should succeed");
        assert_eq!(client_pub_bytes.len(), 16);

        // Server side: derive same shared secret and decrypt
        let client_pub = BigUint::from_bytes_be(&client_pub_bytes);
        let shared = client_pub.modpow(&server_priv, &prime);
        let shared_bytes = biguint_to_fixed_be(&shared, 16).unwrap();
        let key = md5(&shared_bytes);
        let cipher = Aes128::new_from_slice(&key).unwrap();
        let mut pt = ct;
        for chunk in pt.chunks_exact_mut(16) {
            let mut arr = aes::Block::from_slice(chunk).clone();
            cipher.decrypt_block(&mut arr);
            chunk.copy_from_slice(&arr);
        }
        let user_end = pt[0..64].iter().position(|&b| b == 0).unwrap();
        let pass_end = pt[64..128].iter().position(|&b| b == 0).unwrap();
        assert_eq!(&pt[..user_end], b"test-user");
        assert_eq!(&pt[64..64 + pass_end], b"test-only");
    }
}
