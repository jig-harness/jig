import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { endStatements, keepStatements } from "../statements.ts";

const TEXT = "SELECT ? AS n";

test("a text is prepared once, and a closed connection answers no kept one", () => {
  const reader = new Database(":memory:");
  keepStatements(reader);
  const statement = reader.prepare(TEXT);
  expect(reader.prepare(TEXT)).toBe(statement);
  expect(statement.get(7)).toEqual({ n: 7 });
  reader.close();
  expect(() => statement.get(7)).toThrow();
  expect(() => reader.prepare(TEXT)).toThrow();
});

test("closing a connection ends the statements that are left", () => {
  const db = new Database(":memory:");
  endStatements(db);
  const left = db.prepare("SELECT 1 AS n UNION SELECT 2");
  expect(left.values()).toEqual([[1], [2]]);
  // Without that, SQLite would refuse to close here.
  db.close(true);
  expect(() => left.get()).toThrow();
});
