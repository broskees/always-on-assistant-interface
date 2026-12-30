import { DatabaseSync } from "node:sqlite";
import type { Store, StoreTransaction } from "../runtime.ts";

/** A durable `Store` in one SQLite file. Several processes may share the file. */
export class SqliteStore implements Store {
  readonly #db: DatabaseSync;
  // One SQLite connection holds one transaction at a time, so this process queues.
  #tail: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    this.#db.exec(
      "CREATE TABLE IF NOT EXISTS aai_records (connection_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (connection_id, key)) WITHOUT ROWID",
    );
  }

  transaction<T>(connectionId: string, work: (tx: StoreTransaction) => Promise<T>): Promise<T> {
    const run = this.#tail.then(async () => {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        const result = await work(this.#records(connectionId));
        this.#db.exec("COMMIT");
        return result;
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    });
    this.#tail = run.catch(() => undefined);
    return run;
  }

  /** Waits for running transactions, then closes the file. */
  async close(): Promise<void> {
    await this.#tail;
    this.#db.close();
  }

  #records(connectionId: string): StoreTransaction {
    const db = this.#db;
    return {
      get: async (key) => {
        const row = db.prepare("SELECT value FROM aai_records WHERE connection_id = ? AND key = ?").get(connectionId, key);
        return row === undefined ? undefined : JSON.parse(String(row.value));
      },
      put: async (key, value) => {
        db.prepare("INSERT INTO aai_records VALUES (?, ?, ?) ON CONFLICT (connection_id, key) DO UPDATE SET value = excluded.value").run(
          connectionId,
          key,
          JSON.stringify(value),
        );
      },
      delete: async (key) => {
        db.prepare("DELETE FROM aai_records WHERE connection_id = ? AND key = ?").run(connectionId, key);
      },
      list: async (prefix, { after, limit } = {}) => {
        const rows = db
          .prepare("SELECT key, value FROM aai_records WHERE connection_id = ? AND key > ? AND substr(key, 1, ?) = ? ORDER BY key LIMIT ?")
          .all(connectionId, after !== undefined && after > prefix ? after : prefix, prefix.length, prefix, limit ?? -1);
        return rows.map((row) => ({ key: String(row.key), value: JSON.parse(String(row.value)) }));
      },
    };
  }
}
