// Shared by Node and browser. Keys are provisioned out-of-band by the local PC.
// No server-side key exchange or private-key storage.
const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const b64 = bytes => {
  let value = '';
  for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(value);
};
export const unb64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
export const randomKey = () => b64(crypto.getRandomValues(new Uint8Array(32)));
export const id = () => crypto.randomUUID();
export async function digest(value) {
  return b64(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}
async function key(secret, use) {
  const bytes = unb64(secret);
  if (bytes.length !== 32) throw new Error('Invalid key');
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [use]);
}
function aad(e) {
  return encoder.encode(JSON.stringify([e.v, e.institution, e.deviceId, e.requestId, e.direction, e.expiresAt]));
}
export async function seal(secret, metadata, payload) {
  const e = { v: 1, ...metadata };
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(payload));
  if (plaintext.length > 512 * 1024) throw new Error('Response too large; narrow the query');
  const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(e), tagLength: 128 }, await key(secret, 'encrypt'), plaintext);
  return { ...e, iv: b64(iv), ciphertext: b64(new Uint8Array(bytes)) };
}
export async function open(secret, e, expected) {
  if (e?.v !== 1 || Object.entries(expected).some(([k, v]) => e[k] !== v) ||
      !Number.isSafeInteger(e.expiresAt) || e.expiresAt < Date.now() || e.expiresAt > Date.now() + 60000 ||
      typeof e.ciphertext !== 'string' || e.ciphertext.length > 710000) throw new Error('Invalid encrypted message');
  const iv = unb64(e.iv);
  if (iv.length !== 12) throw new Error('Invalid encrypted message');
  const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad(e), tagLength: 128 }, await key(secret, 'decrypt'), unb64(e.ciphertext));
  return JSON.parse(decoder.decode(bytes));
}
