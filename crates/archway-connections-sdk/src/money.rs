pub const MAX_SAFE_MINOR_UNITS: i64 = 9_007_199_254_740_991;

const ZERO_DECIMAL: &[&str] = &[
    "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND",
    "VUV", "XAF", "XOF", "XPF",
];
const THREE_DECIMAL: &[&str] = &["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"];

pub fn currency_exponent(currency: &str) -> u32 {
    let upper = currency.trim().to_ascii_uppercase();
    if ZERO_DECIMAL.contains(&upper.as_str()) {
        0
    } else if THREE_DECIMAL.contains(&upper.as_str()) {
        3
    } else {
        2
    }
}

pub fn to_minor(amount: &str, currency: &str) -> Option<i64> {
    let trimmed = amount.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (negative, rest) = match trimmed.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, trimmed),
    };
    let (whole, frac) = match rest.split_once('.') {
        Some((w, f)) => {
            if f.is_empty() || f.contains('.') {
                return None;
            }
            (w, f)
        }
        None => (rest, ""),
    };
    if whole.is_empty()
        || !whole.bytes().all(|b| b.is_ascii_digit())
        || !frac.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }

    let exp = currency_exponent(currency) as usize;
    let whole_trimmed = whole.trim_start_matches('0');
    let effective_whole = if whole_trimmed.is_empty() {
        "0"
    } else {
        whole_trimmed
    };
    if effective_whole.len() + exp > 18 {
        return None;
    }

    let mut digits = String::with_capacity(effective_whole.len() + exp);
    digits.push_str(effective_whole);
    if frac.len() >= exp {
        digits.push_str(&frac[..exp]);
    } else {
        digits.push_str(frac);
        for _ in 0..(exp - frac.len()) {
            digits.push('0');
        }
    }
    let round_up = if frac.len() > exp && frac.as_bytes()[exp] >= b'5' {
        1_i128
    } else {
        0_i128
    };
    let parsed = digits.parse::<i128>().ok()?.checked_add(round_up)?;
    if parsed > i128::from(MAX_SAFE_MINOR_UNITS) {
        return None;
    }
    let signed = if negative && parsed != 0 {
        -parsed
    } else {
        parsed
    };
    i64::try_from(signed).ok()
}

pub fn to_major(minor: i64, currency: &str) -> String {
    let exp = currency_exponent(currency) as usize;
    if exp == 0 {
        return minor.to_string();
    }
    let negative = minor < 0;
    let abs = i128::from(minor).unsigned_abs();
    let scale = 10_u128.pow(exp as u32);
    let whole = abs / scale;
    let frac = abs % scale;
    let sign = if negative { "-" } else { "" };
    format!("{sign}{whole}.{frac:0width$}", width = exp)
}
