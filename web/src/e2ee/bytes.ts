import { base64ToBytes, bytesToBase64 } from 'ts-mls';

/** Base64 and UTF-8 helpers that work in a browser and in Node (no `Buffer`). */
export const b64 = (bytes: Uint8Array): string => bytesToBase64(bytes);
export const unb64 = (s: string): Uint8Array => base64ToBytes(s);
export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
export const text = (b: Uint8Array): string => new TextDecoder().decode(b);

/** A random id, URL safe. */
export const randomId = (bytes = 16): string =>
  b64(crypto.getRandomValues(new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
