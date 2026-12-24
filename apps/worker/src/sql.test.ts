import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { migrate } from "./sql.ts";
import { sqliteExecutor } from "./sqlite.test-helpers.ts";

test("migrate applies each migration once, in order", () => {
  const db = new Database(":memory:");
  const sql = sqliteExecutor(db);
  const first = [["CREATE TABLE a (x INTEGER)"]];
  migrate(sql, first);
  sql.exec("INSERT INTO a (x) VALUES (1)");
  migrate(sql, first); // no-op: would fail if CREATE TABLE ran again

  migrate(sql, [...first, ["ALTER TABLE a ADD COLUMN y TEXT"]]);
  expect(sql.exec("SELECT x, y FROM a")).toEqual([{ x: 1, y: null }]);
  expect(sql.exec("SELECT version FROM schema_version")).toEqual([
    { version: 2 },
  ]);
});

test("a failed migration rolls back and is retried next time", () => {
  const sql = sqliteExecutor();
  expect(() =>
    migrate(sql, [["CREATE TABLE a (x INTEGER)", "NOT SQL"]]),
  ).toThrow();
  expect(sql.exec("SELECT name FROM sqlite_master WHERE name = 'a'")).toEqual(
    [],
  );
  migrate(sql, [["CREATE TABLE a (x INTEGER)"]]);
  expect(sql.exec("SELECT version FROM schema_version")).toEqual([
    { version: 1 },
  ]);
});
