// What an archive of a release may hold: exactly what its maker writes for
// the files in it. Each refused archive here is the good one with one thing
// changed and its checksum written again, so nothing but that thing refuses it.
import { expect, test } from "bun:test";
import {
  archiveOf,
  type Files,
  filesOf,
  modeOf,
} from "../../../packages/harness/src/archive.ts";

const BLOCK = 512;
const LONG = `${"folder/".repeat(20)}file.ts`;
const FILES: Files = new Map([
  ["a.ts", Buffer.from("export {};\n")],
  ["bin/run", Buffer.from("#!/bin/sh\nexit 0\n")],
  ["empty", Buffer.alloc(0)],
  [LONG, Buffer.from("deep")],
  ["whole-block", Buffer.alloc(BLOCK, "x")],
]);

function archived(files: Files = FILES): Buffer {
  const archive = archiveOf(files);
  if (!archive.ok) throw new Error(archive.reason);
  return archive.value;
}

/** Writes the header's checksum again after a change. */
function resum(block: Buffer): void {
  block.fill(" ", 148, 156);
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
}

/** The archive with its first file's header changed. */
function withHeader(change: (block: Buffer) => void): Buffer {
  const archive = Buffer.from(archived());
  const block = archive.subarray(0, BLOCK);
  change(block);
  resum(block);
  return archive;
}

const text = (at: number, length: number, value: string) => (block: Buffer) => {
  block.fill(0, at, at + length);
  block.write(value, at);
};

test("an archive gives back its files, and a program's mode follows from its first line", () => {
  const read = filesOf(archived());
  if (!read.ok) throw new Error(read.reason);
  expect([...read.value].sort(([a], [b]) => (a < b ? -1 : 1))).toEqual(
    [...FILES].sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  expect([...FILES.values()].map(modeOf)).toEqual([
    0o644, 0o755, 0o644, 0o644, 0o644,
  ]);
});

test("the order in which the files were found changes nothing", () => {
  expect(archived(new Map([...FILES].reverse()))).toEqual(archived());
});

test("tar reads the archive as what it is", () => {
  const ran = Bun.spawnSync(["tar", "-tvf", "-"], {
    stdin: archived(),
    env: { PATH: process.env.PATH ?? "", TZ: "UTC", LC_ALL: "C" },
  });
  expect(ran.stderr.toString()).toBe("");
  const lines = ran.stdout.toString().trim().split("\n");
  expect(lines).toHaveLength(FILES.size);
  expect(lines.find((line) => line.endsWith(" bin/run"))).toStartWith(
    "-rwxr-xr-x",
  );
  expect(lines.find((line) => line.endsWith(" a.ts"))).toStartWith(
    "-rw-r--r--",
  );
});

test("the same change of nothing is accepted, so a refusal below is the change's own", () => {
  expect(filesOf(withHeader(() => undefined)).ok).toBe(true);
});

test.each<[string, (block: Buffer) => void]>([
  ["a symbolic link", text(156, 1, "2")],
  ["a hard link", text(156, 1, "1")],
  ["a folder", text(156, 1, "5")],
  ["a device", text(156, 1, "3")],
  ["a long name kept in an entry of its own", text(156, 1, "L")],
  ["a link's target", text(157, 100, "/etc/passwd")],
  ["an absolute path", text(0, 100, "/a.ts")],
  ["a path that leads outside", text(0, 100, "../a.ts")],
  ["a path that leads outside from within", text(0, 100, "a/../../b.ts")],
  ["a path with a dot for a folder", text(0, 100, "./a.ts")],
  ["a path with an empty name", text(0, 100, "a//b.ts")],
  ["a folder's name", text(0, 100, "a/")],
  ["no name", text(0, 100, "")],
  ["a backslash in a name", text(0, 100, "a\\b.ts")],
  ["a line break in a name", text(0, 100, "a\nb.ts")],
  ["a prefix that leads outside", text(345, 155, "..")],
  ["an absolute prefix", text(345, 155, "/etc")],
  ["a prefix where the name has room", text(345, 155, "sub")],
  ["the mode of a program on a text", text(100, 8, "0000755\0")],
  ["a mode that lets everybody write", text(100, 8, "0000666\0")],
  ["a mode with set-user-id", text(100, 8, "0004755\0")],
  ["a user's number", text(108, 8, "0001750\0")],
  ["a group's number", text(116, 8, "0001750\0")],
  ["a user's name", text(265, 32, "someone")],
  ["a time", text(136, 12, "14716000000\0")],
  ["a size that is no number", text(124, 12, "0000000001x\0")],
  ["a size beyond the archive", text(124, 12, "77777777777\0")],
  ["a byte after the name's end", (block) => block.write("x", 50)],
  ["a byte after the header's fields", (block) => block.write("x", 505)],
])("%s is refused", (_name, change) => {
  const read = filesOf(withHeader(change));
  expect(read.ok ? [...read.value.keys()] : read.code).toBe(
    "version-incompatible",
  );
});

const firstEntry = (archive: Buffer): Buffer => archive.subarray(0, 2 * BLOCK);

test.each<[string, (archive: Buffer) => Buffer]>([
  ["a file named twice", (it) => Buffer.concat([firstEntry(it), it])],
  [
    "files in another order",
    (it) => {
      const rest = it.subarray(2 * BLOCK, -2 * BLOCK);
      return Buffer.concat([rest, firstEntry(it), it.subarray(-2 * BLOCK)]);
    },
  ],
  ["something after its end", (it) => Buffer.concat([it, Buffer.alloc(BLOCK)])],
  ["a hidden file after its end", (it) => Buffer.concat([it, it])],
  ["no end", (it) => it.subarray(0, -2 * BLOCK)],
  ["half an end", (it) => it.subarray(0, -BLOCK)],
  ["a cut file", (it) => it.subarray(0, BLOCK + 4)],
  [
    "something in a file's padding",
    (it) => {
      const changed = Buffer.from(it);
      changed.write("x", 2 * BLOCK - 1);
      return changed;
    },
  ],
  [
    "a wrong checksum",
    (it) => {
      const changed = Buffer.from(it);
      changed.write("0", 148);
      changed.write("7", 150);
      return changed;
    },
  ],
  ["no bytes at all", () => Buffer.alloc(0)],
  [
    "a compressed archive",
    (it) => Buffer.from(Bun.gzipSync(Uint8Array.from(it))),
  ],
])("an archive with %s is refused", (_name, change) => {
  expect(filesOf(change(archived())).ok).toBe(false);
});

test.each([
  "/a.ts",
  "../a.ts",
  "a/../b.ts",
  "a//b.ts",
  "",
  "a\\b.ts",
  "a\u0000b.ts",
  "a/con",
  "NUL.txt",
  "com1/b.ts",
  "a./b.ts",
  "a.ts ",
  "what?.ts",
  "a|b.ts",
  `${"n".repeat(101)}`,
  `${"d".repeat(160)}/file.ts`,
])("no archive is made of a file called %j", (path) => {
  expect(archiveOf(new Map([[path, Buffer.from("x")]])).ok).toBe(false);
});

test.each(["console.ts", ".com1", "a b/c d.ts", "nulls/com.ts", "[id].ts"])(
  "an archive holds a file called %j",
  (path) => {
    const made = archiveOf(new Map([[path, Buffer.from("x")]]));
    expect(made.ok && filesOf(made.value).ok).toBe(true);
  },
);
