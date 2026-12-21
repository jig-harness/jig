import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { keepStatements } from "../statements.ts";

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
