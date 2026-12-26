import { expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireRoomFor, ROOM_BYTES } from "../room.ts";

const TRY = `
const { requireRoomFor } = await import(process.argv[1]);
try {
  requireRoomFor([process.argv[2]]);
  console.log("room");
} catch (error) {
  console.log(error.code);
}`;

/** Try it in a process that may write no file larger than `bytes`. */
function tried(path: string, bytes: number) {
  const { exitCode, stdout, stderr } = Bun.spawnSync([
    "bash",
    "-c",
    `trap '' XFSZ; ulimit -f ${bytes / 1024}; exec "$@"`,
    "bash",
    process.execPath,
    "-e",
    TRY,
    join(import.meta.dir, "../room.ts"),
    path,
  ]);
  expect([exitCode, stderr.toString()]).toEqual([0, ""]);
  return stdout.toString().trim();
}

test("room is what a start writes and the write-ahead log it moves, and nothing stays behind", () => {
  const folder = mkdtempSync(join(tmpdir(), "hub-room-"));
  try {
    const path = join(folder, "hub.sqlite");
    expect(tried(path, ROOM_BYTES)).toBe("room");
    expect(tried(path, ROOM_BYTES - 1024)).toBe("EFBIG");
    writeFileSync(`${path}-wal`, Buffer.alloc(1024));
    // A kill left this here.
    writeFileSync(`${path}-room`, "old");
    expect(tried(path, ROOM_BYTES)).toBe("EFBIG");
    expect(tried(path, ROOM_BYTES + 1024)).toBe("room");
    expect(readdirSync(folder)).toEqual(["hub.sqlite-wal"]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("the room of every path stands at the same time, as on one disk", () => {
  const folder = mkdtempSync(join(tmpdir(), "hub-room-"));
  const paths = ["hub", "log", "copy"].map((name) => join(folder, name));
  const held: (readonly [string, number])[] = [];
  try {
    const fails = () =>
      requireRoomFor(paths, () => {
        for (const name of readdirSync(folder).sort())
          held.push([name, statSync(join(folder, name)).size]);
        throw new Error("the server is full");
      });
    expect(fails).toThrow("the server is full");
    expect(held).toEqual([
      ["copy-room", ROOM_BYTES],
      ["hub-room", ROOM_BYTES],
      ["log-room", ROOM_BYTES],
    ]);
    expect(readdirSync(folder)).toEqual([]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
