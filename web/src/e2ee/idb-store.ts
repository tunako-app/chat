import type { KeyValueStore } from './store';

const STORE = 'kv';

function open(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const wrap = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

/** The browser's store: one IndexedDB database per signed-in person, so two accounts on one browser never meet. */
export class IdbStore implements KeyValueStore {
  private db?: Promise<IDBDatabase>;

  constructor(private readonly name: string) {}

  private async tx(mode: IDBTransactionMode) {
    this.db ??= open(this.name);
    return (await this.db).transaction(STORE, mode).objectStore(STORE);
  }

  async get(key: string) {
    return ((await wrap((await this.tx('readonly')).get(key))) as string | undefined) ?? null;
  }
  async set(key: string, value: string) {
    await wrap((await this.tx('readwrite')).put(value, key));
  }
  async delete(key: string) {
    await wrap((await this.tx('readwrite')).delete(key));
  }
  async list(prefix: string) {
    const keys = (await wrap((await this.tx('readonly')).getAllKeys())) as string[];
    return keys.filter((k) => k.startsWith(prefix));
  }
}
