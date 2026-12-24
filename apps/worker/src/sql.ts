// The small interfaces the Durable Object logic is written against (§5.2), so
// tests can run it with `bun:sqlite` and a fake clock instead of workerd.

/** A value SQLite stores, as Durable Object SQL returns it. */
export type SqlValue = string | number | null | ArrayBuffer;

/** A row: column name to value. */
export type SqlRow = Record<string, SqlValue>;

/**
 * Runs SQL synchronously, like Durable Object SQL (`ctx.storage.sql`). Each
 * call runs one statement.
 */
export interface SqlExecutor {
  /** Runs `query` with `?` placeholders bound to `bindings`; returns its rows. */
  exec<T extends SqlRow = SqlRow>(query: string, ...bindings: SqlValue[]): T[];
  /** Runs `fn` in a transaction: it commits if `fn` returns, rolls back if it throws. */
  transaction<T>(fn: () => T): T;
}

export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/** Adapts a Durable Object's storage to {@link SqlExecutor}. */
export function durableObjectSql(storage: DurableObjectStorage): SqlExecutor {
  return {
    exec: <T extends SqlRow>(query: string, ...bindings: SqlValue[]) =>
      storage.sql.exec<T>(query, ...bindings).toArray(),
    transaction: (fn) => storage.transactionSync(fn),
  };
}

/**
 * Brings the schema up to date. `migrations[i]` is a list of statements that
 * moves the schema from version `i` to `i + 1`; append to the list, never
 * edit an entry that has shipped. Each migration runs in its own transaction.
 */
export function migrate(sql: SqlExecutor, migrations: readonly string[][]) {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)",
  );
  const row = sql.exec<{ version: number }>(
    "SELECT version FROM schema_version WHERE id = 1",
  )[0];
  for (let v = row?.version ?? 0; v < migrations.length; v++) {
    sql.transaction(() => {
      for (const statement of migrations[v]!) sql.exec(statement);
      sql.exec(
        "INSERT INTO schema_version (id, version) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version",
        v + 1,
      );
    });
  }
}
