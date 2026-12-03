//! base64url — secretbox.js·synckey.js·push.js 의 toB64u/fromB64u 와 같은 결과.
//! 디코드는 브라우저 `atob`(WHATWG forgiving-base64)의 관대함까지 그대로 따른다:
//! 공백 제거, 끝 `=` 1~2개 허용, 남는 비트 무시.

const ALPHA: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// toB64u — 표준 base64 후 `+`→`-`, `/`→`_`, 끝 `=` 제거.
pub fn encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        let take = chunk.len() + 1;
        for i in 0..take {
            let c = ALPHA[((n >> (18 - 6 * i)) & 63) as usize];
            out.push(match c {
                b'+' => '-',
                b'/' => '_',
                c => c as char,
            });
        }
    }
    out
}

/// WHATWG forgiving-base64 decode(`atob`). 실패하면 None(JS 는 DOMException 을 던진다).
pub fn atob(input: &str) -> Option<Vec<u8>> {
    // atob 는 문자열을 먼저 "ASCII 공백 제거" 한다.
    let mut s: Vec<u8> = Vec::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\t' | '\n' | '\u{c}' | '\r' | ' ' => {}
            c if c.is_ascii() => s.push(c as u8),
            _ => return None,
        }
    }
    if s.len() % 4 == 0 {
        if s.ends_with(b"==") {
            s.truncate(s.len() - 2);
        } else if s.ends_with(b"=") {
            s.truncate(s.len() - 1);
        }
    }
    if s.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits = 0u32;
    for c in s {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32;
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

/// fromB64u — `-`→`+`, `_`→`/`, `=` 로 4의 배수까지 채운 뒤 atob.
pub fn decode(s: &str) -> Option<Vec<u8>> {
    let b64: String = s.chars().map(|c| match c {
        '-' => '+',
        '_' => '/',
        c => c,
    }).collect();
    // JS: b64.length 는 UTF-16 길이
    let len = b64.encode_utf16().count();
    let pad = (4 - (len % 4)) % 4;
    let padded = format!("{}{}", b64, "=".repeat(pad));
    atob(&padded)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip_and_forgiving() {
        for n in 0..40u8 {
            let v: Vec<u8> = (0..n).map(|i| i.wrapping_mul(37).wrapping_add(250)).collect();
            assert_eq!(decode(&encode(&v)).unwrap(), v);
        }
        assert_eq!(encode(&[0xfb, 0xff]), "-_8");
        assert_eq!(decode("-_8").unwrap(), vec![0xfb, 0xff]);
        assert_eq!(decode("-_9").unwrap(), vec![0xfb, 0xff]); // 남는 비트 무시(atob)
        assert!(decode("abcde").is_none()); // 길이 %4 == 1
        assert!(decode("ab*c").is_none());
        assert_eq!(atob("QU JD").unwrap(), b"ABC"); // 공백 제거
        assert!(decode("QU JD").is_none()); // JS: 채움이 공백 포함 길이로 계산돼 "=" 가 남는다
        assert_eq!(decode("QUI=").unwrap(), b"AB");
        assert!(decode("QU=I").is_none());
    }
}
