// Scope: a connection that only reads the Hub's SQLite file.
import { Database } from "bun:sqlite";
import { keepStatements } from "./statements.ts";

export function openSqlite(databasePath: string): Database {
  const reader = new Database(databasePath, {
    readonly: true,
    safeIntegers: true,
    strict: true,
  });
  keepStatements(reader);
  return reader;
}
