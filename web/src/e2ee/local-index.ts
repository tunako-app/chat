/** Words of a text, lower case, without accents: what the local search compares. */
export const words = (text: string): string[] =>
  text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .match(/[\p{L}\p{N}_]+/gu) ?? [];

/**
 * The device's own search index for direct messages (CHAT-078): the server cannot search ciphertext, so each device
 * indexes what it decrypted. An inverted index word -> message keys, kept in memory and rebuilt from the local history
 * when the app starts. A query word matches by prefix, like the server's channel search.
 */
export class LocalIndex {
  private readonly index = new Map<string, Set<string>>();

  add(key: string, text: string): void {
    for (const w of new Set(words(text))) {
      const keys = this.index.get(w) ?? new Set();
      keys.add(key);
      this.index.set(w, keys);
    }
  }

  remove(key: string, text: string): void {
    for (const w of words(text)) this.index.get(w)?.delete(key);
  }

  /** Keys of the messages that contain every word of the query (each as a prefix). */
  search(query: string): string[] {
    const terms = words(query);
    if (terms.length === 0) return [];
    let found: Set<string> | undefined;
    for (const term of terms) {
      const hit = new Set<string>();
      for (const [w, keys] of this.index) if (w.startsWith(term)) for (const k of keys) hit.add(k);
      const previous: Set<string> | undefined = found;
      found = previous ? new Set([...previous].filter((k) => hit.has(k))) : hit;
    }
    return [...(found ?? [])];
  }
}
