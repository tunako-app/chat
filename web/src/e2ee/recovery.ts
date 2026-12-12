/**
 * The recovery bundle (CHAT-077). MLS gives forward secrecy: a new device can never read old messages from the
 * server, so the only way to keep history across devices is to keep it, encrypted, somewhere the person alone can
 * open. The bundle is the decrypted local history, encrypted with a key shown to the person ONCE and never sent to
 * Chat. Lose the key and every device, and the encrypted history is lost; Chat cannot help and the admin cannot.
 */
import { b64, unb64 } from './bytes';

const ALGORITHM = 'AES-GCM';
const text = new TextEncoder();

/** 32 random bytes as `XXXX-XXXX-...` (base32 without lookalikes), the form a person can read out and type. */
export function newRecoveryKey(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(26));
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  return (chars.match(/.{1,4}/g) as string[]).join('-');
}

async function keyOf(recoveryKey: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    text.encode(recoveryKey.replace(/[\s-]/g, '').toUpperCase()),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: text.encode('tunako-chat-recovery'),
      info: text.encode('history'),
    },
    material,
    { name: ALGORITHM, length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function seal(recoveryKey: string, data: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt(
    { name: ALGORITHM, iv },
    await keyOf(recoveryKey),
    text.encode(JSON.stringify(data)),
  );
  // `v1` then the nonce, then the ciphertext: the algorithm travels with the data, so it can change later.
  return b64(new Uint8Array([1, ...iv, ...new Uint8Array(body)]));
}

export async function open<T>(recoveryKey: string, blob: string): Promise<T> {
  const bytes = unb64(blob);
  if (bytes[0] !== 1) throw new Error('unknown recovery bundle version');
  const plain = await crypto.subtle.decrypt(
    { name: ALGORITHM, iv: bytes.slice(1, 13) },
    await keyOf(recoveryKey),
    bytes.slice(13),
  );
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}
