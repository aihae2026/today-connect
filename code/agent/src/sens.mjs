
/** SENS 는 EUC-KR 기준 바이트로 길이를 센다 — 한글 2바이트. 90바이트를 넘으면 LMS 다. */
export function byteLength(text) {
  let n = 0;
  for (const ch of String(text)) n += ch.charCodeAt(0) > 127 ? 2 : 1;
  return n;
}

/** 90바이트가 경계 — 넘으면 LMS(장문)로 나가고 요금이 올라간다. */
export const messageType = (content) => (byteLength(content) > 90 ? "LMS" : "SMS");
