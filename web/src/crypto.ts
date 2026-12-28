// The 128-bit secret lives only in the QR code, in the URL fragment, which the
// browser never sends to the server. The room name and the AES key are derived
// from it; the key cannot be derived from the room name.

export type Bytes = Uint8Array<ArrayBuffer>;

const IV_LENGTH = 12;
const enc = new TextEncoder();
const dec = new TextDecoder();

export interface Session {
  room: string;
  key: CryptoKey;
}

export function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export const isSecret = (value: string) => /^[\w-]{22}$/.test(value);

export async function openSession(secret: string): Promise<Session> {
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveBits", "deriveKey"]);
  const hkdf = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: enc.encode(info) });

  const room = new Uint8Array(await crypto.subtle.deriveBits(hkdf("quickshare/v1/room"), base, 128));
  const key = await crypto.subtle.deriveKey(hkdf("quickshare/v1/key"), base, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  return { room: Array.from(room, (b) => b.toString(16).padStart(2, "0")).join(""), key };
}

/**
 * Returns IV + ciphertext. `context` is not transmitted but must match on both
 * sides, which detects chunks that were swapped, replayed or reordered.
 */
export async function seal(key: CryptoKey, data: Bytes, context: string): Promise<Bytes> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(context) }, key, data);
  const out = new Uint8Array(IV_LENGTH + body.byteLength);
  out.set(iv);
  out.set(new Uint8Array(body), IV_LENGTH);
  return out;
}

export async function unseal(key: CryptoKey, sealed: Bytes, context: string): Promise<Bytes> {
  const iv = sealed.subarray(0, IV_LENGTH);
  const body = sealed.subarray(IV_LENGTH);
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(context) }, key, body),
  );
}

export const toBytes = (value: unknown): Bytes => enc.encode(JSON.stringify(value));
export const fromBytes = (bytes: Bytes): any => JSON.parse(dec.decode(bytes));
