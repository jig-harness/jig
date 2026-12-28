// A file that is written again after a flush that failed.
import { expect, test } from "bun:test";
import {
  constants,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rewriteFlushed, settleFlushed } from "../disk-flush.ts";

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

test.each([0, 1, 4096, 4097, 65_536, 8 * 1024 * 1024 + 4152])(
  "a file of %d bytes that the disk holds is not written again",
  (size) =>
    onFile(size, (path, bytes) => {
      const stamp = () => {
        const { ctimeNs, mtimeNs } = statSync(path, { bigint: true });
        return [ctimeNs, mtimeNs];
      };
      const before = stamp();
      settleFlushed(path);
      expect(stamp()).toEqual(before);
      expect(readFileSync(path).equals(bytes)).toBe(true);
    }),
);

// The module binds the names of `node:fs` when it loads, so a disk that behaves
// otherwise needs a process of its own.
const program = `
const fs = require("node:fs");
const { readSync, writeSync, constants } = fs;
const [module, path, disk, settle] = process.argv.slice(1);
const isDirect = (file) =>
  (Number.parseInt(/flags:\\s*(\\d+)/.exec(fs.readFileSync("/proc/self/fdinfo/" + file, "utf8"))[1], 8) & constants.O_DIRECT) !== 0;
let direct = 0;
const sector = disk === "has sectors of 16 KiB" ? 16384 : 512;
const whole = (length, at) => {
  if (length % sector || at % sector)
    throw Object.assign(new Error("EINVAL: invalid argument"), { code: "EINVAL" });
};
fs.readSync = (file, bytes, offset, length, at) => {
  if (!isDirect(file))
    return disk === "ends early" && at >= 5000 ? 0
      : readSync(file, bytes, offset, disk === "keeps other bytes" ? length : Math.min(length, 5000 - (at % 5000)), at);
  whole(length, at);
  const read = readSync(file, bytes, offset, length, at);
  if (disk === "never got it" && direct === 0) bytes.fill(0, offset, offset + read);
  return read;
};
fs.writeSync = (file, bytes, ...rest) => {
  if (!isDirect(file)) return writeSync(file, bytes, ...rest);
  whole(rest[1], rest[2]);
  direct += 1;
  if (disk !== "keeps other bytes") return writeSync(file, bytes, ...rest);
  bytes.fill(0, 0, 4096);
  const written = writeSync(file, bytes, ...rest);
  bytes.fill(1, 0, 4096);
  return written;
};
const { [settle]: run } = await import(module);
let refused = "";
try { run(path); } catch (error) { refused = error.name; }
console.log(JSON.stringify({ direct, refused }));
`;

function rewriteOn(
  disk: string,
  path: string,
  settle: "rewriteFlushed" | "settleFlushed" = "rewriteFlushed",
) {
  const module = join(import.meta.dir, "../disk-flush.ts");
  const { stdout, stderr } = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      program,
      module,
      path,
      disk,
      settle,
    ],
    { timeout: 20_000 },
  );
  expect(stderr.toString()).toBe("");
  return JSON.parse(stdout.toString());
}

const onLinux = test.skipIf(!constants.O_DIRECT);

onLinux("a disk that keeps other bytes than it was given is refused", () =>
  onFile(8192, (path) =>
    expect(rewriteOn("keeps other bytes", path)).toEqual({
      direct: 1,
      refused: "UnflushedCommit",
    }),
  ),
);

onLinux("a read that stops in the middle of a block loses nothing", () =>
  onFile(8 * 1024 * 1024 + 20_000, (path, bytes) => {
    expect(rewriteOn("reads short", path)).toEqual({ direct: 2, refused: "" });
    expect(readFileSync(path).equals(bytes)).toBe(true);
  }),
);

onLinux("a disk with sectors of 16 KiB takes the last block too", () =>
  onFile(20_000, (path, bytes) => {
    expect(rewriteOn("has sectors of 16 KiB", path)).toEqual({
      direct: 1,
      refused: "",
    });
    expect(readFileSync(path).equals(bytes)).toBe(true);
  }),
);

onLinux.each([
  ["has sectors of 16 KiB", 0],
  ["never got it", 1],
] as const)(
  "a file is written again only when the disk answers otherwise (%s)",
  (disk, direct) =>
    onFile(20_000, (path, bytes) => {
      expect(rewriteOn(disk, path, "settleFlushed")).toEqual({
        direct,
        refused: "",
      });
      expect(readFileSync(path).equals(bytes)).toBe(true);
    }),
);

onLinux("a file that cannot be read to its end is refused as it is", () =>
  onFile(20_000, (path, bytes) => {
    expect(rewriteOn("ends early", path)).toEqual({
      direct: 0,
      refused: "UnflushedCommit",
    });
    expect(readFileSync(path).equals(bytes)).toBe(true);
  }),
);

// Linux drops a whole piece of the file from memory when a direct write touches
// it, and what no disk holds then reads as zeros.
const dropping = `
const fs = require("node:fs");
const { readSync, writeSync, constants } = fs;
const piece = Number(process.argv[3]);
let gone = [0, 0];
const isDirect = (file) => Number.parseInt(/flags:\\s*(\\d+)/.exec(fs.readFileSync("/proc/self/fdinfo/" + file, "utf8"))[1], 8) & constants.O_DIRECT;
fs.writeSync = (file, bytes, from, length, at) => {
  const written = writeSync(file, bytes, from, length, at);
  if (isDirect(file)) gone = [at + written, Math.ceil((at + written) / piece) * piece];
  return written;
};
fs.readSync = (file, bytes, from, length, at) => {
  const read = readSync(file, bytes, from, length, at);
  if (!isDirect(file) && at < gone[1] && at + read > gone[0])
    bytes.fill(0, from + Math.max(gone[0] - at, 0), from + Math.min(gone[1] - at, read));
  return read;
};
const { rewriteFlushed } = await import(process.argv[1]);
let refused = "";
try { rewriteFlushed(process.argv[2]); } catch (error) { refused = error.name; }
console.log(refused);
`;

test.skipIf(!constants.O_DIRECT).each([
  [8, ""],
  [16, "UnflushedCommit"],
])(
  "a direct write that drops pieces of %d MB from memory loses nothing unseen",
  (megabytes, refused) =>
    onFile(18 * 1024 * 1024 + 4152, (path, bytes) => {
      const module = join(import.meta.dir, "../disk-flush.ts");
      const piece = String(megabytes * 1024 * 1024);
      const { stdout, stderr } = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          dropping,
          module,
          path,
          piece,
        ],
        { timeout: 20_000 },
      );
      expect(stderr.toString()).toBe("");
      expect(stdout.toString().trim()).toBe(refused);
      expect(readFileSync(path).equals(bytes)).toBe(true);
    }),
);
