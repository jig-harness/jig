// Scope: which questions a person put aside until later, in a small file of its
// own beside the Hub's database. It is seen by that person alone, so it reaches
// neither the permanent log nor a backup. When the file is lost, the questions
// are simply back. Opened for each use, so nothing has to be closed at the end.
import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync } from "node:fs";

/** Beside the Hub's database, or where its own files begin on PostgreSQL. */
const laterQuestionsPath = (databasePath: string): string =>
  `${databasePath}.topics`;

function openFile(path: string): Database {
  if (!existsSync(path)) {
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch (error) {
      // Another request made it meanwhile.
      if (!existsSync(path)) throw error;
    }
  }
  const db = new Database(path);
  try {
    db.run("PRAGMA busy_timeout=1000");
    db.run(`CREATE TABLE IF NOT EXISTS later (
      viewer TEXT NOT NULL, ask_id TEXT NOT NULL, until_ms INTEGER NOT NULL,
      PRIMARY KEY(viewer,ask_id))`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export interface LaterQuestions {
  /** Until when each question stays aside for this person. */
  list(person: string, nowMs: number): ReadonlyMap<string, number>;
  /** Put a question aside, or with null take it back. */
  put(
    person: string,
    askId: string,
    untilMs: number | null,
    nowMs: number,
  ): void;
}

export function laterQuestions(databasePath: string): LaterQuestions {
  const path = laterQuestionsPath(databasePath);
  return {
    list(person, nowMs) {
      if (!existsSync(path)) return new Map();
      using db = openFile(path);
      return new Map(
        db
          .query<{ ask_id: string; until_ms: number }, [string, number]>(
            "SELECT ask_id,until_ms FROM later WHERE viewer=? AND until_ms>?",
          )
          .all(person, nowMs)
          .map(({ ask_id, until_ms }) => [ask_id, until_ms]),
      );
    },
    put(person, askId, untilMs, nowMs) {
      using db = openFile(path);
      db.transaction(() => {
        db.query("DELETE FROM later WHERE until_ms<=?").run(nowMs);
        if (untilMs === null)
          db.query("DELETE FROM later WHERE viewer=? AND ask_id=?").run(
            person,
            askId,
          );
        else
          db.query(
            "INSERT INTO later VALUES (?,?,?) ON CONFLICT DO UPDATE SET until_ms=excluded.until_ms",
          ).run(person, askId, untilMs);
      }).immediate();
    },
  };
}
