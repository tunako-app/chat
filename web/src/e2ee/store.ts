/**
 * Where a device keeps its secrets and its decrypted history. A plain key/value store of strings (binary is base64):
 * the browser uses IndexedDB (`idb-store.ts`), a test uses memory. Everything here stays on the device; the recovery
 * bundle is the only thing that leaves it, and only encrypted with a key the server never has.
 */
export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** Keys starting with `prefix`. */
  list(prefix: string): Promise<string[]>;
}

export class MemoryStore implements KeyValueStore {
  private readonly data = new Map<string, string>();

  async get(key: string) {
    return this.data.get(key) ?? null;
  }
  async set(key: string, value: string) {
    this.data.set(key, value);
  }
  async delete(key: string) {
    this.data.delete(key);
  }
  async list(prefix: string) {
    return [...this.data.keys()].filter((k) => k.startsWith(prefix));
  }
}
