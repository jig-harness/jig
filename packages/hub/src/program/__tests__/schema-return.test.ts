import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { returnTo } from "../schema-return.ts";

// The storage module binds the names of `node:fs` when it loads, so the look
// while it flushes the log needs a process of its own.
const program = `
const fs = require("node:fs");
const { fsyncSync } = fs;
const [module, path] = process.argv.slice(1);
const seen = [];
const look = \`
const { Database } = require("bun:sqlite");
try {
  new Database(process.argv[1], { readwrite: true }).query("SELECT * FROM kept").all();
  console.log("opened");
} catch (error) { console.log(error.code); }\`;
fs.fsyncSync = (file) => {
  const name = fs.readlinkSync("/proc/self/fd/" + file);
  if (name === path + "-wal")
    seen.push(Bun.spawnSync([process.execPath, "--no-env-file", "-e", look, path]).stdout.toString().trim());
  fsyncSync(file);
};
const { returnTo } = await import(module);
returnTo(path, (db) => { db.run("DELETE FROM kept WHERE id=1"); });
console.log(JSON.stringify(seen));
`;

test.skipIf(process.platform !== "linux")(
  "nobody opens the database while the way back writes its log again",
  () => {
    const folder = mkdtempSync(join(tmpdir(), "hub-schema-return-"));
    try {
      const path = join(folder, "left.sqlite");
      {
        const from = join(folder, "hub.sqlite");
        using db = new Database(from, { create: true, readwrite: true });
        db.run("PRAGMA journal_mode=WAL");
        db.run("CREATE TABLE kept(id INTEGER PRIMARY KEY)");
        db.run("INSERT INTO kept VALUES(1),(2)");
        // What a kill leaves: a log that nobody folded.
        for (const end of ["", "-wal"]) copyFileSync(from + end, path + end);
      }
      const module = join(import.meta.dir, "../schema-return.ts");
      const { stdout, stderr } = Bun.spawnSync(
        [process.execPath, "--no-env-file", "-e", program, module, path],
        { timeout: 20_000 },
      );
      expect(stderr.toString()).toBe("");
      expect(JSON.parse(stdout.toString())).toEqual(["SQLITE_BUSY"]);
      using db = new Database(path, { readonly: true });
      expect(db.query("SELECT id FROM kept").values()).toEqual([[2]]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
  30_000,
);

test("a database that somebody else has open stays as it is", () => {
  const folder = mkdtempSync(join(tmpdir(), "hub-schema-return-"));
  try {
    const path = join(folder, "hub.sqlite");
    using db = new Database(path, { create: true, readwrite: true });
    db.run("PRAGMA journal_mode=WAL");
    db.run("CREATE TABLE kept(id INTEGER PRIMARY KEY)");
    const stamps = () =>
      [path, `${path}-wal`].map(
        (file) => statSync(file, { bigint: true }).ctimeNs,
      );
    const before = stamps();
    expect(() => returnTo(path, () => undefined)).toThrow("locked");
    expect(stamps()).toEqual(before);
    db.run("INSERT INTO kept VALUES(1)");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
