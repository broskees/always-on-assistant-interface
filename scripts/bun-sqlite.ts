// Stands in for `node:sqlite` in the standalone program: Bun does not have that
// module. It covers only what src/node/sqlite-store.ts uses.

// @ts-expect-error Only Bun has this module.
import { Database } from "bun:sqlite";

export class DatabaseSync {
  readonly #db;
  constructor(path: string) {
    this.#db = new Database(path);
  }
  exec(sql: string): void {
    this.#db.exec(sql);
  }
  prepare(sql: string) {
    const statement = this.#db.query(sql);
    return {
      get: (...values: unknown[]) => statement.get(...values) ?? undefined,
      all: (...values: unknown[]) => statement.all(...values),
      run: (...values: unknown[]) => statement.run(...values),
    };
  }
  close(): void {
    this.#db.close();
  }
}
