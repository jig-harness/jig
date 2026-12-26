// A file that is written again after a flush that failed.
import { expect, test } from "bun:test";
import {
  constants,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rewriteFlushed } from "../disk-flush.ts";

function onFile(size: number, work: (path: string, bytes: Buffer) => void) {
  const folder = mkdtempSync(join(tmpdir(), "hub-rewrite-flushed-"));
  try {
    const path = join(folder, "log");
    const bytes = Buffer.alloc(size);
    for (let at = 0; at < size; at += 1) bytes[at] = (at * 31 + 7) & 255;
    writeFileSync(path, bytes);
    work(path, bytes);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test.each([0, 1, 4096, 4097, 1024 * 1024, 2 * 1024 * 1024 + 4152])(
  "a file of %d bytes is the same after it was written again",
  (size) =>
    onFile(size, (path, bytes) => {
      rewriteFlushed(path);
      expect(readFileSync(path).equals(bytes)).toBe(true);
    }),
);

// The module binds the names of `node:fs` when it loads, so the disk that takes
// a write and keeps other bytes needs a process of its own.
const program = `
const fs = require("node:fs");
const { writeSync, constants } = fs;
let direct = 0;
fs.writeSync = (file, bytes, ...rest) => {
  const flags = /flags:\\s*(\\d+)/.exec(fs.readFileSync("/proc/self/fdinfo/" + file, "utf8"))[1];
  if (!(Number.parseInt(flags, 8) & constants.O_DIRECT)) return writeSync(file, bytes, ...rest);
  direct += 1;
  bytes.fill(0, 0, 4096);
  const written = writeSync(file, bytes, ...rest);
  bytes.fill(1, 0, 4096);
  return written;
};
const { rewriteFlushed } = await import(process.argv[1]);
let refused = "";
try { rewriteFlushed(process.argv[2]); } catch (error) { refused = error.name; }
console.log(JSON.stringify({ direct, refused }));
`;

test.skipIf(!constants.O_DIRECT)(
  "a disk that keeps other bytes than it was given is refused",
  () =>
    onFile(8192, (path) => {
      const module = join(import.meta.dir, "../disk-flush.ts");
      const { stdout, stderr } = Bun.spawnSync(
        [process.execPath, "--no-env-file", "-e", program, module, path],
        { timeout: 20_000 },
      );
      expect(stderr.toString()).toBe("");
      expect(JSON.parse(stdout.toString())).toEqual({
        direct: 1,
        refused: "UnflushedCommit",
      });
    }),
);
