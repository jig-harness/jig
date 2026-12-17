import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export type Query = (sql: string) => Promise<string[]>;
export function connect(target: string): { query: Query; close: () => void } {
  if (target.endsWith(".sqlite")) {
    const db = new Database(target);
    db.exec(
      "pragma busy_timeout=10000;pragma journal_mode=WAL; pragma synchronous=FULL;pragma foreign_keys=ON",
    );
    return {
      close: () => db.close(),
      query: async (sql) => {
        if (/^select/i.test(sql))
          return db
            .query(sql)
            .values()
            .map((row) => row.join("|"));
        db.exec(sql);
        return [];
      },
    };
  }
  const proc = spawn("docker", [
    "exec",
    "-i",
    target,
    "psql",
    "-XqAt",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    "postgres",
  ]);
  proc.stderr.pipe(process.stderr, { end: false });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  return {
    close: () => proc.stdin.end(),
    query: async (sql) => {
      proc.stdin.write(`${sql};\n\\echo END\n`);
      const output: string[] = [];
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done, "postgres disconnected");
        if (line.value === "END") return output;
        output.push(line.value);
      }
    },
  };
}
