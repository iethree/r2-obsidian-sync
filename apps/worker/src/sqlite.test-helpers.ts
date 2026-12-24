// Fakes for the interfaces in `sql.ts`: `bun:sqlite` in place of Durable
// Object SQL, and a clock tests can move.

import { Database, type SQLQueryBindings } from "bun:sqlite";
import type { Clock, SqlExecutor, SqlRow, SqlValue } from "./sql.ts";

/** A {@link SqlExecutor} over a `bun:sqlite` database (in memory by default). */
export function sqliteExecutor(db = new Database(":memory:")): SqlExecutor {
  return {
    exec: <T extends SqlRow>(query: string, ...bindings: SqlValue[]) =>
      db.prepare(query).all(...(bindings as SQLQueryBindings[])) as T[],
    transaction: (fn) => db.transaction(fn)(),
  };
}

/**
 * The subset of `DurableObjectStorage` that `durableObjectSql` uses, over a
 * `bun:sqlite` database, for running the Durable Object classes themselves.
 */
export function fakeDurableObjectStorage(db = new Database(":memory:")) {
  return {
    sql: {
      exec: (query: string, ...bindings: SqlValue[]) => {
        const rows = db
          .prepare(query)
          .all(...(bindings as SQLQueryBindings[])) as SqlRow[];
        return { toArray: () => rows };
      },
    },
    transactionSync: <T>(fn: () => T): T => db.transaction(fn)(),
  };
}

export class FakeClock implements Clock {
  constructor(public time = Date.UTC(2026, 0, 1)) {}
  now(): number {
    return this.time;
  }
  advance(ms: number): void {
    this.time += ms;
  }
}
