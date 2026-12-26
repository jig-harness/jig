import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { returnTo } from "../schema-return.ts";

// The storage module binds the names of `node:fs` when it loads, so a disk that
// fails needs a process of its own.
const program = `
const fs = require("node:fs");
const [module, path] = process.argv.slice(1);
const { fsyncSync } = fs;
fs.fsyncSync = (file) => {
  if (fs.readlinkSync("/proc/self/fd/" + file) !== path + "-wal") return fsyncSync(file);
  // From here on nobody can open the database either.
  fs.chmodSync(path, 0);
  throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
};
const { returnTo } = await import(module);
let refused = "";
try { returnTo(path, () => undefined); } catch (error) { refused = error.message; }
console.log(refused);
`;

// Root opens every file.
test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "a disk that fails while the way back writes the log again leaves the database unfolded",
  () => {
    const folder = mkdtempSync(join(tmpdir(), "hub-schema-return-"));
    try {
      const path = join(folder, "left.sqlite");
      {
        const from = join(folder, "hub.sqlite");
        using db = new Database(from, { create: true, readwrite: true });
        db.run("PRAGMA journal_mode=WAL");
        db.run("CREATE TABLE kept(id INTEGER PRIMARY KEY)");
        // What a kill leaves: a log that nobody folded.
        for (const end of ["", "-wal"]) copyFileSync(from + end, path + end);
      }
      const files = [path, `${path}-wal`];
      const before = files.map((file) => readFileSync(file));
      expect(before[1]?.length).toBeGreaterThan(0);
      const module = join(import.meta.dir, "../schema-return.ts");
      const { stdout, stderr } = Bun.spawnSync(
        [process.execPath, "--no-env-file", "-e", program, module, path],
        { timeout: 20_000 },
      );
      chmodSync(path, 0o600);
      expect(stderr.toString()).toBe("");
      expect(files.map((file) => readFileSync(file))).toEqual(before);
      expect(stdout.toString()).toContain("did not take");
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
