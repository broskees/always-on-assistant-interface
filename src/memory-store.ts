import type { Store, StoreTransaction } from "./runtime.ts";

/** A `Store` that lives as long as its process. For tests and prototypes. */
export class MemoryStore implements Store {
  readonly #data = new Map<string, Map<string, string>>();
  readonly #tails = new Map<string, Promise<unknown>>();

  transaction<T>(connectionId: string, work: (tx: StoreTransaction) => Promise<T>): Promise<T> {
    const previous = this.#tails.get(connectionId) ?? Promise.resolve();
    const run = previous.then(async () => {
      // Work on a copy, and swap it in only on success.
      const draft = new Map(this.#data.get(connectionId));
      const result = await work(mapTransaction(draft));
      this.#data.set(connectionId, draft);
      return result;
    });
    this.#tails.set(connectionId, run.catch(() => undefined));
    return run;
  }
}

function mapTransaction(data: Map<string, string>): StoreTransaction {
  return {
    get: async (key) => parse(data.get(key)),
    put: async (key, value) => void data.set(key, JSON.stringify(value)),
    delete: async (key) => void data.delete(key),
    list: async (prefix, { after, limit } = {}) => {
      const keys = [...data.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort();
      return keys.slice(0, limit).map((key) => ({ key, value: parse(data.get(key)) }));
    },
  };
}

function parse(text: string | undefined): unknown {
  return text === undefined ? undefined : JSON.parse(text);
}
