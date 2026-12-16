use sha2::{Digest, Sha256};
use std::hint::black_box;

const BLOCK_SIZE: usize = 64;
const DEFAULT_TOLERANCE_SEC: u64 = 300;
const MAX_SAFE_TIMESTAMP_SEC: i64 = 9_007_199_254_740_991;

fn hmac_sha256(secret: &[u8], message: &[u8]) -> [u8; 32] {
    let mut key_block = [0_u8; BLOCK_SIZE];
    if secret.len() > BLOCK_SIZE {
        let hashed = Sha256::digest(secret);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..secret.len()].copy_from_slice(secret);
    }

    let mut ipad = [0x36_u8; BLOCK_SIZE];
    let mut opad = [0x5c_u8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let outer_digest = outer.finalize();
    let mut out = [0_u8; 32];
    out.copy_from_slice(&outer_digest);
    out
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode_32(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 {
        return None;
    }
    let bytes = hex.as_bytes();
    let mut out = [0_u8; 32];
    for i in 0..32 {
        let hi = hex_nibble(bytes[i * 2])?;
        let lo = hex_nibble(bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn constant_time_eq(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0_u8;
    for i in 0..32 {
        diff = black_box(diff) | (black_box(a[i]) ^ black_box(b[i]));
    }
    black_box(diff) == 0
}

pub fn sign_webhook_body(raw_body: &str, secret: &str, timestamp_sec: i64) -> String {
    let payload = format!("{timestamp_sec}.{raw_body}");
    let mac = hmac_sha256(secret.as_bytes(), payload.as_bytes());
    format!("t={timestamp_sec},v1={}", hex_encode(&mac))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WebhookVerifyResult {
    pub ok: bool,
    pub timestamp_sec: Option<i64>,
    pub reason: Option<&'static str>,
}

pub fn verify_webhook_signature(
    raw_body: &str,
    signature_header: Option<&str>,
    secret: &str,
    now_sec: i64,
    tolerance_sec: Option<u64>,
) -> WebhookVerifyResult {
    let Some(header) = signature_header.filter(|s| !s.is_empty()) else {
        return WebhookVerifyResult {
            ok: false,
            timestamp_sec: None,
            reason: Some("missing signature header"),
        };
    };
    if secret.is_empty() {
        return WebhookVerifyResult {
            ok: false,
            timestamp_sec: None,
            reason: Some("missing signing secret"),
        };
    }
    let mut timestamp_sec: Option<i64> = None;
    let mut sigs: Vec<[u8; 32]> = Vec::new();
    for part in header.split(',') {
        let Some((k, v)) = part.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim();
        match key {
            "t" => {
                if !val.is_empty() && val.bytes().all(|b| b.is_ascii_digit()) {
                    timestamp_sec = val
                        .parse::<i64>()
                        .ok()
                        .filter(|&n| n <= MAX_SAFE_TIMESTAMP_SEC);
                } else {
                    timestamp_sec = None;
                }
            }
            "v1" => {
                if let Some(decoded) = hex_decode_32(val) {
                    sigs.push(decoded);
                }
            }
            _ => {}
        }
    }
    let Some(ts) = timestamp_sec else {
        return WebhookVerifyResult {
            ok: false,
            timestamp_sec: None,
            reason: Some("missing or invalid timestamp"),
        };
    };
    if sigs.is_empty() {
        return WebhookVerifyResult {
            ok: false,
            timestamp_sec: None,
            reason: Some("missing v1 signature"),
        };
    }
    let tol = tolerance_sec.unwrap_or(DEFAULT_TOLERANCE_SEC);
    if now_sec.abs_diff(ts) > tol {
        return WebhookVerifyResult {
            ok: false,
            timestamp_sec: None,
            reason: Some("signature timestamp outside tolerance window"),
        };
    }
    let payload = format!("{ts}.{raw_body}");
    let expected = hmac_sha256(secret.as_bytes(), payload.as_bytes());
    let mut matched = false;
    for candidate in &sigs {
        if constant_time_eq(candidate, &expected) {
            matched = true;
        }
    }
    if matched {
        WebhookVerifyResult {
            ok: true,
            timestamp_sec: Some(ts),
            reason: None,
        }
    } else {
        WebhookVerifyResult {
            ok: false,
            timestamp_sec: None,
            reason: Some("signature mismatch"),
        }
    }
}
