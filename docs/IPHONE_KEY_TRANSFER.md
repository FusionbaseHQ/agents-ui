# Sending an SSH key to the iPhone app

> **Availability** — This protocol is under development. The transfer controls and native commands are disabled in Agents UI 0.13.0 pending device testing.

Agents UI for Mac can send an SSH private key to the Agents UI iPhone app with QR codes only: no network, Bluetooth, cloud or pasteboard. This document is the protocol specification shared by both apps (version 1).

- Mac: Settings → **iPhone** (`src/components/IphoneKeyTransferSection.tsx`, `src-tauri/src/key_transfer/`)
- iPhone: Keys → **Receive from Mac**, or Add server → SSH key → **Receive from Mac** (`Sources/AgentsUICore/KeyTransfer.swift`, `App/KeyTransferViews.swift`)

## Flow

1. **Mac:** choose a key and type a one-time password twice (at least 12 characters, never saved). The Mac shows the **pairing code** (QR 1), valid for 3 minutes.
2. **iPhone:** scan it. The iPhone shows a random **10-character code** in two groups (for example `7K2M9 QXP4D`).
3. **Mac:** type it into ten one-character boxes. Letters are capitalized automatically, focus moves on by itself, a pasted code fills every box, and dashes and spaces are ignored. **Show encrypted SSH key code** then shows the encrypted key as QR 2…n, cycling through its parts for larger keys.
4. **iPhone:** scan the encrypted SSH key code and enter the one-time password. The iPhone decrypts and checks the key, shows its fingerprint (compare it with the Mac), and **Save** stores it in Keychain on that iPhone only.

Decrypting needs all three of:
- the password, which is in the user's head;
- the pairing secret, which was only ever on the Mac's screen;
- the phone's code, which is shown on the iPhone and typed into a masked field on the Mac.

A recording of the Mac screen alone lacks the code, and the password protects even against someone filming both screens.

## Wire format

All integers are big-endian. `base64url` has no padding.

**Pairing code:** `AUIK1S:` + base64url of 80 bytes:

| Bytes | Field |
|---|---|
| 1 | version `0x01` |
| 1 | type `0x01` |
| 16 | session ID (random) |
| 32 | pairing secret (random) |
| 16 | PBKDF2 salt (random) |
| 4 | PBKDF2 iterations (Mac: 600 000; iPhone accepts 100 000–5 000 000) |
| 8 | created at, Unix seconds |
| 2 | lifetime in seconds (Mac: 180; iPhone accepts 30–600, with ±120 s clock tolerance) |

**Phone code:** 10 characters from the Crockford alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, uniformly random (50 bits). The Mac ignores case, spaces and dashes, and reads O as 0 and I/L as 1.

**Key derivation:**

```
password key = PBKDF2-HMAC-SHA256(password as UTF-8 NFC, salt, iterations, 32 bytes)
key          = HKDF-SHA256(IKM  = password key ‖ pairing secret ‖ phone code (10 ASCII bytes),
                           salt = session ID,
                           info = "agents-ui key transfer v1",
                           L    = 32)
```

**Plaintext:**
- `0x01`
- label length (u16), then the label as UTF-8 (the key file name, at most 120 bytes)
- key length (u32), then the key: the de-armored `openssh-key-v1` bytes. If the key has its own passphrase, it stays protected by it.

**Envelope:**
- `0x01`, session ID (16), nonce (12, random per encryption), then the ChaCha20-Poly1305 (RFC 8439) ciphertext and tag.
- Associated data: `"AUIK1"` ‖ session ID.

**Key codes:** the envelope is split into chunks of at most 360 bytes, at most 32 codes. Each code is `AUIK1K:` + base64url of:
- `0x01`, `0x02`
- session ID (16)
- nonce (12)
- index (u8), count (u8)
- chunk

The nonce identifies one encryption. If the Mac re-encrypts after a mistyped code, the iPhone discards codes from the earlier set instead of mixing them.

QR codes use byte mode and error-correction level M. The Mac renders them with macOS CoreImage (`CIQRCodeGenerator`); the iPhone reads them with AVFoundation.

## Keys that can be sent

The Mac applies the iPhone importer's rules before showing anything:
- **Format:** OpenSSH files (`BEGIN OPENSSH PRIVATE KEY`) holding one Ed25519 key or an RSA key of 2048–8192 bits.
- **Passphrase-protected keys:** only with `aes128/192/256-ctr` and `bcrypt` (16–64-byte salt, 1–1000 rounds), which is what `ssh-keygen` writes.

Legacy PEM, PKCS#8, PuTTY, ECDSA, DSA and security-key (`sk-`) files are listed with the reason they can't be sent. The fingerprint is `SHA256:` plus unpadded base64 of the public key, the same as `ssh-keygen -l`.

## What is and isn't stored

The only thing written anywhere is the final Keychain item on the iPhone: `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, never synchronized. Everything else is discarded after a successful save, a cancel, the 3-minute expiry on the Mac, a 10-minute limit on the iPhone, leaving the screen, or backgrounding or locking the iPhone app.

**Mac**
- The key file is read in the Rust backend and never reaches the web view, which sees only names, fingerprints, QR images (as SVG `<img>` data) and status.
- The password, the phone code, the pairing secret, the derived keys and the key bytes are kept in memory only and overwritten when no longer needed.
- Nothing is written to files, persisted app state, `localStorage` or logs.
- While codes are visible, the window is excluded from screenshots, screen recordings and screen sharing (`NSWindow.sharingType = .none`).
- The password and code fields are cleared as soon as they are submitted.
- Known limit: JavaScript strings can't be reliably wiped. The typed password and code exist briefly in the web view's memory, and in the IPC message that carries them, before reaching Rust.

**iPhone**
- The camera preview has no photo or video output, so frames are never saved.
- The pairing data, received codes, password and decrypted key exist in memory only; intermediate buffers are overwritten.
- No files, pasteboard, iCloud or logs are involved.
- The app's existing privacy cover hides content in the app switcher.

## Dependencies

No new third-party code:
- **Mac:**
  - PBKDF2, HMAC and SHA-256 come from Apple's CommonCrypto (part of macOS). HKDF is RFC 5869 on top of that HMAC.
  - QR codes come from CoreImage via the existing `objc2` dependency.
  - Encryption and randomness use the existing `chacha20poly1305` and `rand_core` crates.
  - `Cargo.toml` and `Cargo.lock` are unchanged.
- **iPhone:** CryptoKit, CommonCrypto and AVFoundation.

## Tests

**Mac:** `cargo test key_transfer`
- RFC 7914 PBKDF2, RFC 5869 HKDF and SHA-256 vectors.
- Key files generated by `ssh-keygen`, with matching fingerprints.
- Code normalization, the pairing layout and frame reassembly.
- QR codes decoded back with Apple's `CIDetector`, and a check that they are never mirrored.
- A pinned cross-platform vector (`protocol::tests::cross_platform_vector`).

**iPhone:** `swift test --filter KeyTransferTests`
- Decrypts the Mac's pinned vector, and rejects a wrong password, a wrong code or a tampered code.
- Lifetime limits, key codes in any order, and restart on re-encryption.
- Real Ed25519 and RSA keys import with unchanged fingerprints.

Regenerate the pinned vector on both sides together if the format changes.
