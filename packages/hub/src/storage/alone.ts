import { Database, SQLiteError } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** SQLITE_CORRUPT and SQLITE_NOTADB: the pages do not form a database. */
export const unreadable = (error: unknown) =>
  error instanceof SQLiteError && [11, 26].includes(error.errno & 0xff);

/** SQLITE_CORRUPT. SQLite says it of a damaged page, and in exactly the same way
 * of a read that ends with EIO inside a statement. */
export const mayBeUnread = (error: unknown) =>
  error instanceof SQLiteError && (error.errno & 0xff) === 11;

// SQLITE_OPEN_READONLY and SQLITE_OPEN_URI.
const openReadonly = 0x01;
const openUri = 0x40;

/** Open a database file without its log, as if no log lay beside it. Bun takes
 * a URI only with numeric flags, so integers arrive as numbers. */
export function openAlone(databasePath: string): Database {
  return new Database(
    `${pathToFileURL(databasePath).href}?immutable=1`,
    openReadonly | openUri,
  );
}

/** A crash inside a checkpoint can leave a header that counts pages not yet
 * written, which SQLite refuses without the log. Read what is there from
 * memory, with the header corrected. */
function openUnfinished(databasePath: string): Database {
  const file = readFileSync(databasePath);
  const pageSize = file.length < 100 ? 0 : file.readUInt16BE(16);
  if (pageSize >= 512) {
    file.writeUInt32BE(Math.floor(file.length / pageSize), 28);
    // Version 2 announces a write-ahead log, which memory does not have.
    file.fill(1, 18, 20);
  }
  return Database.deserialize(file, { readonly: true });
}

/** Read from the main file alone, also while its checkpoint is unfinished. */
export function readAlone<T>(databasePath: string, read: (db: Database) => T) {
  try {
    using db = openAlone(databasePath);
    return read(db);
  } catch (error) {
    if (!unreadable(error)) throw error;
    using db = openUnfinished(databasePath);
    return read(db);
  }
}
