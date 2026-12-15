//! Zero-dependency Rust/WASM compute kernel for Archway Connections & Composable CDP.
//!
//! Exports deterministic, batch-capable kernels with 100% conformance to the TypeScript
//! reference implementations and zero per-call heap leaks across the WASM linear memory boundary:
//!   1. `bucket_batch`          — salted SHA-256 u32_be % 10_000 holdout bucketing (bit-identical to JS/PG/CH)
//!   2. `retl_hash_batch`       — RFC 8259 JSON parser + recursive UTF-16 key-sorted canonical JSON + SHA-256 hex
//!   3. `canonicalize_json`     — deterministic canonical JSON serializer
//!   4. `is_bot_ua` / batch     — single-pass zero-regex crawler/headless-bot User-Agent classifier
//!   5. `is_poison_id` / batch  — single-pass identity poison-sentinel classifier
//!   6. `validate_readonly_sql` — single-pass Postgres/ClickHouse dialect-safe read-only SQL guard

use std::borrow::Cow;
use std::cell::RefCell;

// ============================================================================
// 1. Inline FIPS 180-4 SHA-256 (zero external crates, midstate-cloneable)
// ============================================================================

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

#[derive(Clone)]
struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    #[inline]
    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    #[inline(always)]
    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([block[j], block[j + 1], block[j + 2], block[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    #[inline]
    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        if self.buf_len > 0 {
            let need = 64 - self.buf_len;
            if data.len() < need {
                self.buf[self.buf_len..self.buf_len + data.len()].copy_from_slice(data);
                self.buf_len += data.len();
                return;
            }
            self.buf[self.buf_len..64].copy_from_slice(&data[..need]);
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
            data = &data[need..];
        }
        while data.len() >= 64 {
            let block: &[u8; 64] = data[..64].try_into().unwrap();
            Self::compress(&mut self.state, block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    #[inline]
    fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        Self::compress(&mut self.state, &block);

        let mut out = [0u8; 32];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }

    #[inline]
    fn finalize_u32_be(self) -> u32 {
        let digest = self.finalize();
        u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]])
    }
}

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

#[inline]
fn write_hex32(digest: &[u8; 32], out: &mut Vec<u8>) {
    for &b in digest {
        out.push(HEX_LOWER[(b >> 4) as usize]);
        out.push(HEX_LOWER[(b & 0x0f) as usize]);
    }
}

// ============================================================================
// 2. Deterministic Holdout Bucketing (single + batch)
// ============================================================================

/// Bit-identical to JS `deterministicBucket(salt, profileId)`, Postgres, and ClickHouse.
pub fn deterministic_bucket(salt: &str, profile_id: &str) -> u32 {
    let mut h = Sha256::new();
    h.update(salt.as_bytes());
    h.update(b":");
    h.update(profile_id.as_bytes());
    h.finalize_u32_be() % 10_000
}

/// Computes `deterministic_bucket(salt, id)` for newline-delimited profile IDs into `out` (4 LE bytes per ID).
pub fn bucket_batch_into(salt: &[u8], ids_nl: &[u8], out: &mut Vec<u8>) -> usize {
    out.clear();
    if ids_nl.is_empty() {
        return 0;
    }
    let mut prefix = Sha256::new();
    prefix.update(salt);
    prefix.update(b":");

    let mut count = 0usize;
    for id in ids_nl.split(|&b| b == b'\n') {
        let mut h = prefix.clone();
        h.update(id);
        let bucket = h.finalize_u32_be() % 10_000;
        out.extend_from_slice(&bucket.to_le_bytes());
        count += 1;
    }
    count
}

// ============================================================================
// 3. RFC 8259 JSON Parser + Canonicalizer + Streaming SHA-256 Batch Engine
// ============================================================================

const MAX_JSON_DEPTH: usize = 64;

enum JsonValue<'a> {
    Null,
    Bool(bool),
    RawNumber(&'a str),
    Str(Cow<'a, str>),
    Array(Vec<JsonValue<'a>>),
    Object(Vec<(Cow<'a, str>, JsonValue<'a>)>),
}

struct JsonParser<'a> {
    src: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    #[inline]
    fn new(src: &'a [u8]) -> Self {
        Self { src, pos: 0 }
    }

    #[inline]
    fn skip_ws(&mut self) {
        while self.pos < self.src.len() {
            match self.src[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn parse_value(&mut self, depth: usize) -> Result<JsonValue<'a>, &'static str> {
        if depth > MAX_JSON_DEPTH {
            return Err("JSON nesting depth exceeded");
        }
        self.skip_ws();
        let &b = self.src.get(self.pos).ok_or("unexpected EOF")?;
        match b {
            b'n' => {
                if self.src.get(self.pos..self.pos + 4) == Some(b"null") {
                    self.pos += 4;
                    Ok(JsonValue::Null)
                } else {
                    Err("invalid literal")
                }
            }
            b't' => {
                if self.src.get(self.pos..self.pos + 4) == Some(b"true") {
                    self.pos += 4;
                    Ok(JsonValue::Bool(true))
                } else {
                    Err("invalid literal")
                }
            }
            b'f' => {
                if self.src.get(self.pos..self.pos + 5) == Some(b"false") {
                    self.pos += 5;
                    Ok(JsonValue::Bool(false))
                } else {
                    Err("invalid literal")
                }
            }
            b'"' => self.parse_string().map(JsonValue::Str),
            b'[' => self.parse_array(depth + 1),
            b'{' => self.parse_object(depth + 1),
            b'-' | b'0'..=b'9' => self.parse_number().map(JsonValue::RawNumber),
            _ => Err("unexpected JSON token"),
        }
    }

    fn parse_string(&mut self) -> Result<Cow<'a, str>, &'static str> {
        if self.src.get(self.pos) != Some(&b'"') {
            return Err("expected quote");
        }
        self.pos += 1;
        let start = self.pos;
        // Fast path: scan until closing quote or escape backslash.
        while self.pos < self.src.len() {
            let b = self.src[self.pos];
            if b == b'"' {
                let s = std::str::from_utf8(&self.src[start..self.pos]).map_err(|_| "invalid UTF-8")?;
                self.pos += 1;
                return Ok(Cow::Borrowed(s));
            }
            if b == b'\\' {
                break;
            }
            if b < 0x20 {
                return Err("unescaped control character in JSON string");
            }
            self.pos += 1;
        }
        if self.pos >= self.src.len() {
            return Err("unterminated JSON string");
        }
        // Slow path: decode escape sequences into owned String.
        let prefix = std::str::from_utf8(&self.src[start..self.pos]).map_err(|_| "invalid UTF-8")?;
        let mut out = String::with_capacity(prefix.len() + 16);
        out.push_str(prefix);
        while self.pos < self.src.len() {
            let b = self.src[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(Cow::Owned(out));
            }
            if b == b'\\' {
                self.pos += 1;
                let esc = *self.src.get(self.pos).ok_or("unterminated escape")?;
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            // High surrogate must be followed by \uXXXX low surrogate.
                            if self.src.get(self.pos..self.pos + 2) != Some(b"\\u") {
                                return Err("unpaired high surrogate");
                            }
                            self.pos += 2;
                            let low = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return Err("invalid low surrogate");
                            }
                            let cp = 0x10000 + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                            out.push(char::from_u32(cp).ok_or("invalid unicode scalar")?);
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            return Err("unpaired low surrogate");
                        } else {
                            out.push(char::from_u32(code as u32).ok_or("invalid unicode scalar")?);
                        }
                    }
                    _ => return Err("invalid escape sequence"),
                }
            } else if b < 0x20 {
                return Err("unescaped control character in JSON string");
            } else {
                // Copy UTF-8 chunk up to next quote or backslash.
                let chunk_start = self.pos;
                self.pos += 1;
                while self.pos < self.src.len() {
                    let c = self.src[self.pos];
                    if c == b'"' || c == b'\\' || c < 0x20 {
                        break;
                    }
                    self.pos += 1;
                }
                let s = std::str::from_utf8(&self.src[chunk_start..self.pos]).map_err(|_| "invalid UTF-8")?;
                out.push_str(s);
            }
        }
        Err("unterminated JSON string")
    }

    fn parse_hex4(&mut self) -> Result<u16, &'static str> {
        let bytes = self.src.get(self.pos..self.pos + 4).ok_or("truncated unicode escape")?;
        self.pos += 4;
        let mut val = 0u16;
        for &b in bytes {
            let digit = match b {
                b'0'..=b'9' => (b - b'0') as u16,
                b'a'..=b'f' => (b - b'a' + 10) as u16,
                b'A'..=b'F' => (b - b'A' + 10) as u16,
                _ => return Err("invalid hex digit"),
            };
            val = (val << 4) | digit;
        }
        Ok(val)
    }

    fn parse_number(&mut self) -> Result<&'a str, &'static str> {
        let start = self.pos;
        if self.src.get(self.pos) == Some(&b'-') {
            self.pos += 1;
        }
        match self.src.get(self.pos) {
            Some(&b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.src.get(self.pos), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err("invalid JSON number"),
        }
        if self.src.get(self.pos) == Some(&b'.') {
            self.pos += 1;
            if !matches!(self.src.get(self.pos), Some(b'0'..=b'9')) {
                return Err("invalid JSON fraction");
            }
            while matches!(self.src.get(self.pos), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.src.get(self.pos), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.src.get(self.pos), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.src.get(self.pos), Some(b'0'..=b'9')) {
                return Err("invalid JSON exponent");
            }
            while matches!(self.src.get(self.pos), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        std::str::from_utf8(&self.src[start..self.pos]).map_err(|_| "invalid UTF-8")
    }

    fn parse_array(&mut self, depth: usize) -> Result<JsonValue<'a>, &'static str> {
        self.pos += 1; // '['
        self.skip_ws();
        let mut items = Vec::new();
        if self.src.get(self.pos) == Some(&b']') {
            self.pos += 1;
            return Ok(JsonValue::Array(items));
        }
        loop {
            items.push(self.parse_value(depth)?);
            self.skip_ws();
            match self.src.get(self.pos) {
                Some(&b',') => self.pos += 1,
                Some(&b']') => {
                    self.pos += 1;
                    return Ok(JsonValue::Array(items));
                }
                _ => return Err("expected ',' or ']' in array"),
            }
        }
    }

    fn parse_object(&mut self, depth: usize) -> Result<JsonValue<'a>, &'static str> {
        self.pos += 1; // '{'
        self.skip_ws();
        let mut entries: Vec<(Cow<'a, str>, JsonValue<'a>)> = Vec::new();
        if self.src.get(self.pos) == Some(&b'}') {
            self.pos += 1;
            return Ok(JsonValue::Object(entries));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.src.get(self.pos) != Some(&b':') {
                return Err("expected ':' after object key");
            }
            self.pos += 1;
            let val = self.parse_value(depth)?;
            // Match JS JSON.parse duplicate-key last-write-wins semantics.
            if let Some(existing) = entries.iter_mut().find(|(k, _)| k.as_ref() == key.as_ref()) {
                existing.1 = val;
            } else {
                entries.push((key, val));
            }
            self.skip_ws();
            match self.src.get(self.pos) {
                Some(&b',') => self.pos += 1,
                Some(&b'}') => {
                    self.pos += 1;
                    return Ok(JsonValue::Object(entries));
                }
                _ => return Err("expected ',' or '}' in object"),
            }
        }
    }
}

/// Compare two UTF-8 strings in JS UTF-16 code-unit order (ASCII fast-path).
#[inline]
fn cmp_js_utf16(a: &str, b: &str) -> std::cmp::Ordering {
    if a.is_ascii() && b.is_ascii() {
        a.as_bytes().cmp(b.as_bytes())
    } else {
        a.encode_utf16().cmp(b.encode_utf16())
    }
}

trait ByteSink {
    fn push_bytes(&mut self, bytes: &[u8]);
}

impl ByteSink for Vec<u8> {
    #[inline(always)]
    fn push_bytes(&mut self, bytes: &[u8]) {
        self.extend_from_slice(bytes);
    }
}

impl ByteSink for Sha256 {
    #[inline(always)]
    fn push_bytes(&mut self, bytes: &[u8]) {
        self.update(bytes);
    }
}

fn write_json_string<S: ByteSink>(s: &str, sink: &mut S) {
    sink.push_bytes(b"\"");
    let bytes = s.as_bytes();
    let mut chunk_start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: Option<&[u8]> = match b {
            b'"' => Some(b"\\\""),
            b'\\' => Some(b"\\\\"),
            0x08 => Some(b"\\b"),
            0x0c => Some(b"\\f"),
            b'\n' => Some(b"\\n"),
            b'\r' => Some(b"\\r"),
            b'\t' => Some(b"\\t"),
            0x00..=0x1f => None, // handled below
            _ => continue,
        };
        if i > chunk_start {
            sink.push_bytes(&bytes[chunk_start..i]);
        }
        if let Some(e) = esc {
            sink.push_bytes(e);
        } else {
            let buf = [
                b'\\',
                b'u',
                b'0',
                b'0',
                HEX_LOWER[(b >> 4) as usize],
                HEX_LOWER[(b & 0x0f) as usize],
            ];
            sink.push_bytes(&buf);
        }
        chunk_start = i + 1;
    }
    if chunk_start < bytes.len() {
        sink.push_bytes(&bytes[chunk_start..]);
    }
    sink.push_bytes(b"\"");
}

fn write_canonical_number<S: ByteSink>(raw: &str, sink: &mut S) {
    let b = raw.as_bytes();
    // Fast path: standard decimal integer or non-trailing-zero fraction without exponent, not -0,
    // and NOT a sub-1e-6 decimal (e.g. `0.0000001` which ES Number.prototype.toString formats as `1e-7`).
    let has_exp = b.iter().any(|&c| c == b'e' || c == b'E');
    let is_neg_zero = raw == "-0" || raw.starts_with("-0.");
    let has_dot = b.contains(&b'.');
    let trailing_frac_zero = has_dot && b.last() == Some(&b'0');
    let tiny_decimal = raw.starts_with("0.00000") || raw.starts_with("-0.00000");
    if !has_exp && !is_neg_zero && !trailing_frac_zero && !tiny_decimal && raw.len() <= 15 {
        sink.push_bytes(b);
        return;
    }
    let Ok(v) = raw.parse::<f64>() else {
        sink.push_bytes(b);
        return;
    };
    if !v.is_finite() {
        sink.push_bytes(b"null");
        return;
    }
    if v == 0.0 {
        sink.push_bytes(b"0");
        return;
    }
    let abs = v.abs();
    if abs >= 1e21 {
        let s = format!("{v:e}");
        if let Some(pos) = s.find('e') {
            sink.push_bytes(&s.as_bytes()[..=pos]);
            let exp = &s.as_bytes()[pos + 1..];
            if exp.first() != Some(&b'-') && exp.first() != Some(&b'+') {
                sink.push_bytes(b"+");
            }
            sink.push_bytes(exp);
        } else {
            sink.push_bytes(s.as_bytes());
        }
    } else if abs < 1e-6 {
        let s = format!("{v:e}");
        sink.push_bytes(s.as_bytes());
    } else {
        // Rust's f64 Display uses shortest round-trip decimal formatting (Dragonbox/Ryu),
        // matching ECMAScript Number.prototype.toString for all values in [1e-6, 1e21)
        // including imprecise large floats like 1000000000000000100.
        let s = format!("{v}");
        sink.push_bytes(s.as_bytes());
    }
}

fn write_canonical_value<S: ByteSink>(val: &mut JsonValue<'_>, sink: &mut S) {
    match val {
        JsonValue::Null => sink.push_bytes(b"null"),
        JsonValue::Bool(true) => sink.push_bytes(b"true"),
        JsonValue::Bool(false) => sink.push_bytes(b"false"),
        JsonValue::RawNumber(n) => write_canonical_number(n, sink),
        JsonValue::Str(s) => write_json_string(s, sink),
        JsonValue::Array(items) => {
            sink.push_bytes(b"[");
            for (i, item) in items.iter_mut().enumerate() {
                if i > 0 {
                    sink.push_bytes(b",");
                }
                write_canonical_value(item, sink);
            }
            sink.push_bytes(b"]");
        }
        JsonValue::Object(entries) => {
            entries.sort_by(|(a, _), (b, _)| cmp_js_utf16(a, b));
            sink.push_bytes(b"{");
            for (i, (k, v)) in entries.iter_mut().enumerate() {
                if i > 0 {
                    sink.push_bytes(b",");
                }
                write_json_string(k, sink);
                sink.push_bytes(b":");
                write_canonical_value(v, sink);
            }
            sink.push_bytes(b"}");
        }
    }
}

/// Parses a single JSON value and returns its canonical JSON string (recursively sorted keys).
pub fn canonicalize_json(input: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut parser = JsonParser::new(input);
    let mut val = parser.parse_value(0)?;
    parser.skip_ws();
    if parser.pos != input.len() {
        return Err("trailing tokens after JSON value");
    }
    let mut out = Vec::with_capacity(input.len());
    write_canonical_value(&mut val, &mut out);
    Ok(out)
}

/// Parses newline-delimited JSON rows, streams each row's canonical JSON directly into SHA-256
/// (zero intermediate string allocation), and appends newline-delimited 64-char hex hashes into `out`.
pub fn retl_hash_batch_into(ndjson: &[u8], out: &mut Vec<u8>) -> Result<usize, &'static str> {
    out.clear();
    // Trim trailing newline(s) emitted by warehouse NDJSON streams (e.g. ClickHouse `FORMAT JSONEachRow`).
    let mut trimmed = ndjson;
    while matches!(trimmed.last(), Some(b'\n' | b'\r')) {
        trimmed = &trimmed[..trimmed.len() - 1];
    }
    if trimmed.is_empty() {
        return Ok(0);
    }
    let mut count = 0usize;
    for line in trimmed.split(|&b| b == b'\n') {
        let mut parser = JsonParser::new(line);
        let mut val = parser.parse_value(0)?;
        parser.skip_ws();
        if parser.pos != line.len() {
            return Err("trailing tokens after JSON row");
        }
        let mut hasher = Sha256::new();
        write_canonical_value(&mut val, &mut hasher);
        let digest = hasher.finalize();
        if count > 0 {
            out.push(b'\n');
        }
        write_hex32(&digest, out);
        count += 1;
    }
    Ok(count)
}

// ============================================================================
// 4. Edge Bot User-Agent Classifier (single-pass zero-regex ASCII)
// ============================================================================

#[inline]
fn starts_with_ignore_ascii_case(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.len() >= needle.len() && haystack[..needle.len()].eq_ignore_ascii_case(needle)
}

/// Exact parity with `BOT_UA_RE` in `packages/server/src/ingress-guard.ts`.
pub fn is_bot_user_agent(ua: &[u8]) -> bool {
    if ua.len() < 5 {
        return false;
    }
    let len = ua.len();
    for i in 0..len {
        let rem = &ua[i..];
        match ua[i] | 0x20 {
            b'a' => {
                if starts_with_ignore_ascii_case(rem, b"ahrefsbot") {
                    return true;
                }
            }
            b'b' => {
                if starts_with_ignore_ascii_case(rem, b"bingbot")
                    || starts_with_ignore_ascii_case(rem, b"baiduspider")
                    || starts_with_ignore_ascii_case(rem, b"bytespider")
                {
                    return true;
                }
            }
            b'd' => {
                if starts_with_ignore_ascii_case(rem, b"duckduckbot")
                    || starts_with_ignore_ascii_case(rem, b"dotbot")
                    || starts_with_ignore_ascii_case(rem, b"datadoghq")
                {
                    return true;
                }
            }
            b'f' => {
                if starts_with_ignore_ascii_case(rem, b"facebookexternalhit") {
                    return true;
                }
            }
            b'g' => {
                if starts_with_ignore_ascii_case(rem, b"googlebot") {
                    return true;
                }
            }
            b'h' => {
                if starts_with_ignore_ascii_case(rem, b"headlesschrome") {
                    return true;
                }
            }
            b'l' => {
                if starts_with_ignore_ascii_case(rem, b"linkedinbot")
                    || starts_with_ignore_ascii_case(rem, b"lighthouse")
                {
                    return true;
                }
            }
            b'm' => {
                if starts_with_ignore_ascii_case(rem, b"mj12bot") {
                    return true;
                }
            }
            b'p' => {
                if starts_with_ignore_ascii_case(rem, b"petalbot")
                    || starts_with_ignore_ascii_case(rem, b"phantomjs")
                    || starts_with_ignore_ascii_case(rem, b"puppeteer")
                    || starts_with_ignore_ascii_case(rem, b"playwright")
                    || starts_with_ignore_ascii_case(rem, b"pingdom")
                {
                    return true;
                }
            }
            b's' => {
                if starts_with_ignore_ascii_case(rem, b"slurp")
                    || starts_with_ignore_ascii_case(rem, b"semrushbot")
                {
                    return true;
                }
            }
            b't' => {
                if starts_with_ignore_ascii_case(rem, b"twitterbot") {
                    return true;
                }
            }
            b'u' => {
                if starts_with_ignore_ascii_case(rem, b"uptimebot") {
                    return true;
                }
            }
            b'y' => {
                if starts_with_ignore_ascii_case(rem, b"yandexbot") {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

pub fn bot_ua_batch_into(uas_nl: &[u8], out: &mut Vec<u8>) -> usize {
    out.clear();
    if uas_nl.is_empty() {
        return 0;
    }
    for line in uas_nl.split(|&b| b == b'\n') {
        out.push(if is_bot_user_agent(line) { 1 } else { 0 });
    }
    out.len()
}

// ============================================================================
// 5. Poison-ID Sentinel Classifier (single-pass ASCII)
// ============================================================================

/// Exact parity with `isPoisonIdentityId` in `packages/spec/src/taxonomy.ts`.
pub fn is_poison_identity_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let b = trimmed.as_bytes();
    if b.iter().all(|&c| c == b'0' || c == b'-') {
        return true;
    }
    match b.len() {
        2 => {
            b.eq_ignore_ascii_case(b"na") || b == b"-1"
        }
        3 => {
            b.eq_ignore_ascii_case(b"nil")
                || b.eq_ignore_ascii_case(b"nan")
                || b.eq_ignore_ascii_case(b"n/a")
        }
        4 => {
            b.eq_ignore_ascii_case(b"null")
                || b.eq_ignore_ascii_case(b"none")
                || b.eq_ignore_ascii_case(b"anon")
                || b.eq_ignore_ascii_case(b"true")
        }
        5 => {
            b.eq_ignore_ascii_case(b"guest") || b.eq_ignore_ascii_case(b"false")
        }
        7 => b.eq_ignore_ascii_case(b"unknown"),
        9 => {
            b.eq_ignore_ascii_case(b"undefined") || b.eq_ignore_ascii_case(b"anonymous")
        }
        _ => false,
    }
}

pub fn poison_id_batch_into(ids_nl: &str, out: &mut Vec<u8>) -> usize {
    out.clear();
    if ids_nl.is_empty() {
        return 0;
    }
    for line in ids_nl.split('\n') {
        out.push(if is_poison_identity_id(line) { 1 } else { 0 });
    }
    out.len()
}

// ============================================================================
// 6. Single-Pass Dialect-Safe Read-Only SQL Guard (Postgres + ClickHouse)
// ============================================================================

pub const MAX_RETL_SQL_LENGTH: usize = 16_384;

fn is_forbidden_keyword(upper: &str) -> bool {
    matches!(
        upper,
        "INSERT"
            | "UPDATE"
            | "DELETE"
            | "MERGE"
            | "DROP"
            | "ALTER"
            | "TRUNCATE"
            | "CREATE"
            | "GRANT"
            | "REVOKE"
            | "COPY"
            | "CALL"
            | "DO"
            | "EXECUTE"
            | "PREPARE"
            | "DEALLOCATE"
            | "SET"
            | "RESET"
            | "VACUUM"
            | "ANALYZE"
            | "CLUSTER"
            | "LOCK"
            | "LISTEN"
            | "NOTIFY"
            | "LOAD"
            | "SECURITY"
            | "INTO"
            | "COMMIT"
            | "ROLLBACK"
            | "SAVEPOINT"
    )
}

fn is_forbidden_function(upper: &str) -> bool {
    matches!(
        upper,
        "PG_READ_FILE"
            | "PG_READ_BINARY_FILE"
            | "PG_LS_DIR"
            | "PG_LS_LOGDIR"
            | "PG_LS_WALDIR"
            | "PG_LS_TMPDIR"
            | "PG_LS_ARCHIVE_STATUSDIR"
            | "PG_STAT_FILE"
            | "PG_RELOAD_CONF"
            | "PG_ROTATE_LOGFILE"
            | "SET_CONFIG"
            | "QUERY_TO_XML"
            | "QUERY_TO_XML_AND_XMLSCHEMA"
            | "QUERY_TO_XMLSCHEMA"
            | "TABLE_TO_XML"
            | "TABLE_TO_XML_AND_XMLSCHEMA"
            | "DATABASE_TO_XML"
            | "SCHEMA_TO_XML"
            | "LO_IMPORT"
            | "LO_EXPORT"
            | "LO_GET"
            | "LO_PUT"
            | "LO_FROM_BYTEA"
            | "LO_UNLINK"
            | "DBLINK"
            | "DBLINK_EXEC"
            | "DBLINK_CONNECT"
            | "DBLINK_CONNECT_U"
            | "DBLINK_SEND_QUERY"
            | "DBLINK_OPEN"
            | "DBLINK_GET_RESULT"
            | "PG_SLEEP"
            | "PG_SLEEP_FOR"
            | "PG_SLEEP_UNTIL"
            | "PG_TERMINATE_BACKEND"
            | "PG_CANCEL_BACKEND"
            | "PG_ADVISORY_LOCK"
            | "PG_ADVISORY_LOCK_SHARED"
            | "PG_ADVISORY_XACT_LOCK"
            | "PG_ADVISORY_XACT_LOCK_SHARED"
            | "PG_TRY_ADVISORY_LOCK"
            | "PG_TRY_ADVISORY_XACT_LOCK"
            | "URL"
            | "URLCLUSTER"
            | "REMOTE"
            | "REMOTESECURE"
            | "FILE"
            | "FILECLUSTER"
            | "S3"
            | "S3CLUSTER"
            | "GCS"
            | "HDFS"
            | "HDFSCLUSTER"
            | "MYSQL"
            | "POSTGRESQL"
            | "JDBC"
            | "ODBC"
            | "MONGODB"
            | "REDIS"
            | "SQLITE"
            | "EXECUTABLE"
            | "EXECUTABLEPOOL"
            | "ICEBERG"
            | "ICEBERGS3"
            | "DELTALAKE"
            | "HUDI"
            | "AZUREBLOBSTORAGE"
            | "INPUT"
            | "CLUSTERALLREPLICAS"
            | "SLEEP"
            | "SLEEPEACHROW"
            | "ADDRESSSTOLINE"
            | "DEMANGLE"
    )
}

#[inline]
fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

#[inline]
fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

#[inline]
fn is_ident_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Exact parity with `validateReadOnlySql` in `packages/sdk/src/sql-guard.ts`.
pub fn validate_readonly_sql(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("query_sql must not be empty".to_string());
    }
    if trimmed.encode_utf16().count() > MAX_RETL_SQL_LENGTH {
        return Err(format!("query_sql exceeds {MAX_RETL_SQL_LENGTH} characters"));
    }

    let bytes = trimmed.as_bytes();
    let len = bytes.len();
    let mut skeleton = String::with_capacity(len);
    let mut semi_positions: Vec<usize> = Vec::new();
    let mut last_code_idx: Option<usize> = None;
    let mut i = 0usize;

    while i < len {
        let b = bytes[i];
        let next = bytes.get(i + 1).copied();

        // Whitespace (supports Unicode whitespace cleanly via char decoding when >= 0x80)
        if b.is_ascii_whitespace() {
            skeleton.push(b as char);
            i += 1;
            continue;
        }
        if b >= 0x80 {
            let ch = trimmed[i..].chars().next().unwrap();
            let ch_len = ch.len_utf8();
            if ch.is_whitespace() {
                skeleton.push(ch);
                i += ch_len;
                continue;
            }
            last_code_idx = Some(i + ch_len - 1);
            skeleton.push(ch);
            i += ch_len;
            continue;
        }

        // Line comment (`--`)
        if b == b'-' && next == Some(b'-') {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            skeleton.push(' ');
            continue;
        }
        // Reject C-style line comments (`//`)
        if b == b'/' && next == Some(b'/') {
            return Err("C-style line comments (//) are not permitted; use -- instead".to_string());
        }
        // Reject hash line comments (`#`, `#!`, `#\s`)
        if b == b'#' {
            let is_hash_comment = match next {
                None => true,
                Some(b'!') => true,
                Some(nb) if nb.is_ascii_whitespace() => true,
                Some(nb) if nb >= 0x80 => trimmed[i + 1..].chars().next().is_some_and(char::is_whitespace),
                _ => false,
            };
            if is_hash_comment {
                return Err("hash line comments (#) are not permitted; use -- instead".to_string());
            }
        }
        // Block comment (`/* ... */`) rejecting nested `/*`
        if b == b'/' && next == Some(b'*') {
            i += 2;
            let mut closed = false;
            while i < len {
                if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                    return Err("nested SQL block comments are not permitted".to_string());
                }
                if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return Err("unterminated SQL block comment".to_string());
            }
            skeleton.push(' ');
            continue;
        }
        // Stray closing block comment delimiter
        if b == b'*' && next == Some(b'/') {
            return Err("unexpected SQL block comment terminator".to_string());
        }

        // Escape strings (`E'...'`) and Unicode-escaped literals/identifiers (`U&'...'`, `U&"..."`)
        let at_word_boundary = i == 0 || !is_word_byte(bytes[i - 1]);
        if at_word_boundary && (b == b'E' || b == b'e') && next == Some(b'\'') {
            return Err("PostgreSQL escape string literals (E'...') are not permitted".to_string());
        }
        if at_word_boundary
            && (b == b'U' || b == b'u')
            && next == Some(b'&')
            && matches!(bytes.get(i + 2), Some(b'\'' | b'"'))
        {
            return Err("Unicode-escaped SQL literals/identifiers (U&...) are not permitted".to_string());
        }

        // Single-quoted string literal
        if b == b'\'' {
            i += 1;
            let mut closed = false;
            while i < len {
                if bytes[i] == b'\\' && bytes.get(i + 1) == Some(&b'\'') {
                    return Err(
                        "backslash-escaped quotes in SQL string literals are not permitted; use '' instead"
                            .to_string(),
                    );
                }
                if bytes[i] == b'\'' {
                    if bytes.get(i + 1) == Some(&b'\'') {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return Err("unterminated SQL string literal".to_string());
            }
            last_code_idx = Some(i - 1);
            skeleton.push_str("''");
            continue;
        }

        // Double-quoted identifier
        if b == b'"' {
            let start = i;
            i += 1;
            let mut closed = false;
            while i < len {
                if bytes[i] == b'\\' && bytes.get(i + 1) == Some(&b'"') {
                    return Err(
                        "backslash-escaped quotes in SQL identifiers are not permitted; use \"\" instead"
                            .to_string(),
                    );
                }
                if bytes[i] == b'"' {
                    if bytes.get(i + 1) == Some(&b'"') {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed || i - start < 2 {
                return Err("unterminated SQL identifier".to_string());
            }
            last_code_idx = Some(i - 1);
            skeleton.push_str(&trimmed[start..i]);
            continue;
        }

        // Backtick-quoted identifier
        if b == b'`' {
            let start = i;
            i += 1;
            let mut closed = false;
            while i < len {
                if bytes[i] == b'\\' && bytes.get(i + 1) == Some(&b'`') {
                    return Err(
                        "backslash-escaped backticks in SQL identifiers are not permitted; use `` instead"
                            .to_string(),
                    );
                }
                if bytes[i] == b'`' {
                    if bytes.get(i + 1) == Some(&b'`') {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed || i - start < 2 {
                return Err("unterminated SQL identifier".to_string());
            }
            last_code_idx = Some(i - 1);
            skeleton.push_str(&trimmed[start..i]);
            continue;
        }

        // Dollar-quoting (`$$` or `$tag$`, including PostgreSQL non-ASCII UTF-8 tag bytes `>= 0x80`)
        if b == b'$' {
            let mut j = i + 1;
            while j < len && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_' || bytes[j] >= 0x80) {
                j += 1;
            }
            if bytes.get(j) == Some(&b'$') {
                return Err("dollar-quoted SQL strings are not permitted".to_string());
            }
        }

        if b == b';' {
            semi_positions.push(i);
        }
        last_code_idx = Some(i);
        skeleton.push(b as char);
        i += 1;
    }

    if semi_positions.len() > 1 {
        return Err("multiple SQL statements are not permitted".to_string());
    }
    if semi_positions.len() == 1 && Some(semi_positions[0]) != last_code_idx {
        return Err("multiple SQL statements are not permitted".to_string());
    }

    let mut skel = skeleton.trim();
    if let Some(stripped_semi) = skel.strip_suffix(';') {
        skel = stripped_semi.trim();
    }
    if skel.is_empty() {
        return Err("query_sql contains no SQL statement".to_string());
    }
    if skel.contains(';') {
        return Err("multiple SQL statements are not permitted".to_string());
    }

    // First word must be SELECT or WITH.
    let skel_bytes = skel.as_bytes();
    let mut fw_end = 0usize;
    while fw_end < skel_bytes.len() && (skel_bytes[fw_end].is_ascii_alphabetic() || skel_bytes[fw_end] == b'_') {
        fw_end += 1;
    }
    let first_word = &skel[..fw_end];
    if !first_word.eq_ignore_ascii_case("SELECT") && !first_word.eq_ignore_ascii_case("WITH") {
        return Err("query_sql must be a read-only SELECT or WITH query".to_string());
    }

    // Single pass over skeleton:
    //  * Quoted identifiers (`"..."` / `` `...` ``) followed by optional whitespace + `(` are checked against FORBIDDEN_FUNCTIONS.
    //  * Unquoted identifier tokens are checked against FORBIDDEN_KEYWORDS and FORBIDDEN_FUNCTIONS.
    let mut k = 0usize;
    let mut upper_buf = String::with_capacity(32);
    while k < skel_bytes.len() {
        let ch = skel_bytes[k];
        if ch == b'"' || ch == b'`' {
            let quote = ch;
            k += 1;
            upper_buf.clear();
            while k < skel_bytes.len() {
                if skel_bytes[k] == quote {
                    if skel_bytes.get(k + 1) == Some(&quote) {
                        upper_buf.push(quote as char);
                        k += 2;
                        continue;
                    }
                    k += 1;
                    break;
                }
                if skel_bytes[k] < 0x80 {
                    upper_buf.push((skel_bytes[k] as char).to_ascii_uppercase());
                    k += 1;
                } else {
                    let c = skel[k..].chars().next().unwrap();
                    upper_buf.push(c);
                    k += c.len_utf8();
                }
            }
            // Peek ahead across whitespace for `(`
            let mut p = k;
            while p < skel_bytes.len() {
                if skel_bytes[p].is_ascii_whitespace() {
                    p += 1;
                } else if skel_bytes[p] >= 0x80 {
                    let c = skel[p..].chars().next().unwrap();
                    if c.is_whitespace() {
                        p += c.len_utf8();
                    } else {
                        break;
                    }
                } else {
                    break;
                }
            }
            if skel_bytes.get(p) == Some(&b'(') && is_forbidden_function(&upper_buf) {
                return Err(format!("forbidden SQL function: {upper_buf}"));
            }
            continue;
        }

        if is_ident_start(ch) {
            let start = k;
            k += 1;
            while k < skel_bytes.len() && is_ident_cont(skel_bytes[k]) {
                k += 1;
            }
            // Match JS `\b([A-Za-z_][A-Za-z0-9_]*)\b`: preceded by non-word char (digits count as word chars).
            if start == 0 || !is_ident_cont(skel_bytes[start - 1]) {
                upper_buf.clear();
                for &wb in &skel_bytes[start..k] {
                    upper_buf.push((wb as char).to_ascii_uppercase());
                }
                if is_forbidden_keyword(&upper_buf) {
                    return Err(format!("forbidden SQL keyword: {upper_buf}"));
                }
                if is_forbidden_function(&upper_buf) {
                    return Err(format!("forbidden SQL function: {upper_buf}"));
                }
            }
            continue;
        }
        k += 1;
    }

    let cleaned = if let Some(&semi_idx) = semi_positions.first() {
        format!("{} {}", &trimmed[..semi_idx], &trimmed[semi_idx + 1..]).trim().to_string()
    } else {
        trimmed.to_string()
    };
    Ok(cleaned)
}

// ============================================================================
// 7. Zero-Leak Reusable Linear-Memory WASM ABI
// ============================================================================

const SHRINK_THRESHOLD_BYTES: usize = 1_048_576;
const BASE_BUFFER_BYTES: usize = 65_536;

thread_local! {
    static IN_BUF: RefCell<Vec<u8>> = RefCell::new(Vec::with_capacity(BASE_BUFFER_BYTES));
    static IN_BUF2: RefCell<Vec<u8>> = RefCell::new(Vec::with_capacity(BASE_BUFFER_BYTES));
    static OUT_BUF: RefCell<Vec<u8>> = RefCell::new(Vec::with_capacity(BASE_BUFFER_BYTES));
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_in_ptr(len: usize) -> *mut u8 {
    IN_BUF.with(|b| {
        let mut buf = b.borrow_mut();
        if buf.capacity() > SHRINK_THRESHOLD_BYTES && len <= BASE_BUFFER_BYTES {
            buf.clear();
            buf.shrink_to(BASE_BUFFER_BYTES);
        }
        if buf.len() < len {
            buf.resize(len, 0);
        }
        buf.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_in2_ptr(len: usize) -> *mut u8 {
    IN_BUF2.with(|b| {
        let mut buf = b.borrow_mut();
        if buf.capacity() > SHRINK_THRESHOLD_BYTES && len <= BASE_BUFFER_BYTES {
            buf.clear();
            buf.shrink_to(BASE_BUFFER_BYTES);
        }
        if buf.len() < len {
            buf.resize(len, 0);
        }
        buf.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_out_ptr() -> *const u8 {
    OUT_BUF.with(|b| b.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_out_len() -> usize {
    OUT_BUF.with(|b| b.borrow().len())
}

/// Batch deterministic holdout bucketing.
/// Input: `IN_BUF[0..salt_len]` = salt UTF-8, `IN_BUF2[0..ids_len]` = newline-delimited profile IDs.
/// Output: `OUT_BUF` contains `count * 4` little-endian `u32` buckets. Returns `count`.
#[unsafe(no_mangle)]
pub extern "C" fn wasm_bucket_batch(salt_len: usize, ids_len: usize) -> usize {
    IN_BUF.with(|b1| {
        IN_BUF2.with(|b2| {
            OUT_BUF.with(|o| {
                let s = b1.borrow();
                let ids = b2.borrow();
                let mut out = o.borrow_mut();
                bucket_batch_into(&s[..salt_len], &ids[..ids_len], &mut out)
            })
        })
    })
}

/// Single JSON canonicalization. Returns 1 on ok (`OUT_BUF` = canonical JSON), 0 on error (`OUT_BUF` = error UTF-8).
#[unsafe(no_mangle)]
pub extern "C" fn wasm_canonicalize_json(len: usize) -> u32 {
    IN_BUF.with(|b| {
        OUT_BUF.with(|o| {
            let src = b.borrow();
            let mut out = o.borrow_mut();
            out.clear();
            match canonicalize_json(&src[..len]) {
                Ok(bytes) => {
                    out.extend_from_slice(&bytes);
                    1
                }
                Err(err) => {
                    out.extend_from_slice(err.as_bytes());
                    0
                }
            }
        })
    })
}

/// Batch Reverse ETL canonical-JSON + SHA-256 hashing over newline-delimited JSON rows in `IN_BUF[0..len]`.
/// Returns `1` on ok (`OUT_BUF` = newline-delimited 64-char hex hashes), `0` on parse error (`OUT_BUF` = error).
#[unsafe(no_mangle)]
pub extern "C" fn wasm_retl_hash_batch(len: usize) -> u32 {
    IN_BUF.with(|b| {
        OUT_BUF.with(|o| {
            let src = b.borrow();
            let mut out = o.borrow_mut();
            match retl_hash_batch_into(&src[..len], &mut out) {
                Ok(_) => 1,
                Err(err) => {
                    out.clear();
                    out.extend_from_slice(err.as_bytes());
                    0
                }
            }
        })
    })
}

/// Single User-Agent bot check on `IN_BUF[0..len]`. Returns 1 if bot, 0 otherwise.
#[unsafe(no_mangle)]
pub extern "C" fn wasm_is_bot_ua(len: usize) -> u32 {
    IN_BUF.with(|b| if is_bot_user_agent(&b.borrow()[..len]) { 1 } else { 0 })
}

/// Batch User-Agent bot check on newline-delimited UAs in `IN_BUF[0..len]`.
/// Writes 1 byte (`0` or `1`) per line into `OUT_BUF`. Returns count.
#[unsafe(no_mangle)]
pub extern "C" fn wasm_bot_ua_batch(len: usize) -> usize {
    IN_BUF.with(|b| {
        OUT_BUF.with(|o| bot_ua_batch_into(&b.borrow()[..len], &mut o.borrow_mut()))
    })
}

/// Single poison-ID check on `IN_BUF[0..len]`. Returns 1 if poison, 0 otherwise.
#[unsafe(no_mangle)]
pub extern "C" fn wasm_is_poison_id(len: usize) -> u32 {
    IN_BUF.with(|b| {
        let buf = b.borrow();
        match std::str::from_utf8(&buf[..len]) {
            Ok(s) => if is_poison_identity_id(s) { 1 } else { 0 },
            Err(_) => 1,
        }
    })
}

/// Batch poison-ID check on newline-delimited IDs in `IN_BUF[0..len]`.
/// Writes 1 byte (`0` or `1`) per line into `OUT_BUF`. Returns count.
#[unsafe(no_mangle)]
pub extern "C" fn wasm_poison_id_batch(len: usize) -> usize {
    IN_BUF.with(|b| {
        OUT_BUF.with(|o| {
            let buf = b.borrow();
            let mut out = o.borrow_mut();
            match std::str::from_utf8(&buf[..len]) {
                Ok(s) => poison_id_batch_into(s, &mut out),
                Err(_) => {
                    out.clear();
                    0
                }
            }
        })
    })
}

/// Read-only SQL guard on `IN_BUF[0..len]`.
/// Returns 1 on valid SQL (`OUT_BUF` = cleaned SQL), 0 on rejection (`OUT_BUF` = error string).
#[unsafe(no_mangle)]
pub extern "C" fn wasm_validate_readonly_sql(len: usize) -> u32 {
    IN_BUF.with(|b| {
        OUT_BUF.with(|o| {
            let buf = b.borrow();
            let mut out = o.borrow_mut();
            out.clear();
            let Ok(raw) = std::str::from_utf8(&buf[..len]) else {
                out.extend_from_slice(b"invalid UTF-8 in query_sql");
                return 0;
            };
            match validate_readonly_sql(raw) {
                Ok(cleaned) => {
                    out.extend_from_slice(cleaned.as_bytes());
                    1
                }
                Err(err) => {
                    out.extend_from_slice(err.as_bytes());
                    0
                }
            }
        })
    })
}

// ============================================================================
// 8. Native Rust Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_nist_vectors() {
        let mut h = Sha256::new();
        h.update(b"abc");
        let mut hex = Vec::new();
        write_hex32(&h.finalize(), &mut hex);
        assert_eq!(
            std::str::from_utf8(&hex).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn deterministic_bucket_matches_batch() {
        let mut out = Vec::new();
        let count = bucket_batch_into(b"holdout_v1", b"prof_1\nprof_2\nprof_3", &mut out);
        assert_eq!(count, 3);
        assert_eq!(out.len(), 12);
        for (idx, id) in ["prof_1", "prof_2", "prof_3"].iter().enumerate() {
            let got = u32::from_le_bytes(out[idx * 4..idx * 4 + 4].try_into().unwrap());
            assert_eq!(got, deterministic_bucket("holdout_v1", id));
            assert!(got < 10_000);
        }
    }

    #[test]
    fn canonicalize_json_sorts_keys_recursively_and_dedups() {
        let input = br#"{"z": 1, "a": {"d": true, "b": [null, -0, "hi\n\"there\""]}, "z": 2}"#;
        let out = canonicalize_json(input).unwrap();
        assert_eq!(
            std::str::from_utf8(&out).unwrap(),
            r#"{"a":{"b":[null,0,"hi\n\"there\""],"d":true},"z":2}"#
        );
    }

    #[test]
    fn retl_hash_batch_matches_canonical_sha256() {
        let rows = b"{\"b\":2,\"a\":1}\n{\"a\":1,\"b\":2}";
        let mut out = Vec::new();
        let n = retl_hash_batch_into(rows, &mut out).unwrap();
        assert_eq!(n, 2);
        let text = std::str::from_utf8(&out).unwrap();
        let lines: Vec<&str> = text.split('\n').collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].len(), 64);
        assert_eq!(lines[0], lines[1]);
    }

    #[test]
    fn bot_ua_and_poison_id_classifiers() {
        assert!(is_bot_user_agent(b"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"));
        assert!(is_bot_user_agent(b"Mozilla/5.0 HeadlessChrome/124.0"));
        assert!(!is_bot_user_agent(b"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0"));
        assert!(is_poison_identity_id("NULL"));
        assert!(is_poison_identity_id("00000000-0000-0000-0000-000000000000"));
        assert!(is_poison_identity_id("  ---000---  "));
        assert!(!is_poison_identity_id("usr_01J9XYZ"));
    }

    #[test]
    fn sql_guard_allows_safe_select_and_blocks_mutations_and_escapes() {
        assert_eq!(
            validate_readonly_sql("SELECT \"update\", 1 FROM users; -- ok").unwrap(),
            "SELECT \"update\", 1 FROM users  -- ok"
        );
        assert!(validate_readonly_sql("SELECT pg_sleep(5)").is_err());
        assert!(validate_readonly_sql("SELECT \"pg_sleep\"(5)").is_err());
        assert!(validate_readonly_sql("SELECT 1; DROP TABLE users").is_err());
        assert!(validate_readonly_sql("SELECT E'abc\\'").is_err());
        assert!(validate_readonly_sql("SELECT $$evil$$").is_err());
        assert!(validate_readonly_sql("/* outer /* inner */ */ SELECT 1").is_err());
    }
}
