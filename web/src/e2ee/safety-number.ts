import { sha256 } from '@noble/hashes/sha2.js';

/** The part of the API a device needs to show somebody's identity: the signature keys of their active devices. */
export interface PublicDevice {
  id: string;
  userId: string;
  signaturePublicKey: string;
  credential: string;
  fingerprint: string;
}

const utf8 = (s: string) => new TextEncoder().encode(s);

/** 30 digits (six groups of five) that stand for all the active devices of one person. */
function digitsOf(userId: string, devices: PublicDevice[]): string[] {
  const keys = devices.map((d) => `${d.id}:${d.signaturePublicKey}`).sort();
  let digest = sha256(utf8(`${userId}\n${keys.join('\n')}`));
  for (let i = 0; i < 1024; i++) digest = sha256(digest); // a little stretching, so the number is not a bare hash
  return Array.from({ length: 6 }, (_, i) => {
    const n =
      (digest[i * 4] * 2 ** 24 +
        digest[i * 4 + 1] * 2 ** 16 +
        digest[i * 4 + 2] * 2 ** 8 +
        digest[i * 4 + 3]) %
      100_000;
    return String(n).padStart(5, '0');
  });
}

/**
 * The code two people compare, in person or by phone, to be sure nobody slid into their conversation (CHAT-076).
 * Twelve groups of five digits: each person's half, the lower user id first, so both sides compute the same code.
 * It changes when either person enrols or revokes a device.
 */
export function safetyNumber(
  me: string,
  mine: PublicDevice[],
  them: string,
  theirs: PublicDevice[],
): string[] {
  const halves = [
    { id: me, digits: digitsOf(me, mine) },
    { id: them, digits: digitsOf(them, theirs) },
  ].sort((a, b) => (a.id < b.id ? -1 : 1));
  return halves.flatMap((h) => h.digits);
}
