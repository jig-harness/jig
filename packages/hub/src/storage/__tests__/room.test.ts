import { expect, test } from "bun:test";
import {
  fstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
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

test("room is what a start writes and the write-ahead log it moves, and no file comes or goes", () => {
  const folder = mkdtempSync(join(tmpdir(), "hub-room-"));
  try {
    const path = join(folder, "hub.sqlite");
    expect(tried(path, ROOM_BYTES)).toBe("room");
    expect(tried(path, ROOM_BYTES - 1024)).toBe("EFBIG");
    writeFileSync(`${path}-wal`, Buffer.alloc(1024));
    // The log's copy may have any name.
    writeFileSync(`${path}-room`, "not ours");
    expect(tried(path, ROOM_BYTES)).toBe("EFBIG");
    expect(tried(path, ROOM_BYTES + 1024)).toBe("room");
    expect(readdirSync(folder).sort()).toEqual([
      "hub.sqlite-room",
      "hub.sqlite-wal",
    ]);
    expect(readFileSync(`${path}-room`, "utf8")).toBe("not ours");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** The sizes of the open files of this process that were made in `folder`, by
 * the start of their names. */
function openIn(folder: string) {
  const sizes = new Map<string | undefined, number>();
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      const path = readlinkSync(`/proc/self/fd/${fd}`);
      if (path.startsWith(`${folder}/`))
        sizes.set(
          path.slice(folder.length + 1).split("-")[0],
          fstatSync(Number(fd)).size,
        );
    } catch {
      // The listing itself had this one open.
    }
  }
  return sizes;
}

// Only Linux names the open files of a process.
test.skipIf(process.platform !== "linux")(
  "the room of every path stands at the same time, as on one disk, and a kill leaves none of it",
  () => {
    const folder = mkdtempSync(join(tmpdir(), "hub-room-"));
    const paths = ["hub", "log", "copy"].map((name) => join(folder, name));
    let held: ReturnType<typeof openIn> | undefined;
    let named: string[] | undefined;
    try {
      const fails = () =>
        requireRoomFor(paths, () => {
          held = openIn(folder);
          named = readdirSync(folder);
          throw new Error("the server is full");
        });
      expect(fails).toThrow("the server is full");
      expect(held).toEqual(
        new Map([
          ["hub", ROOM_BYTES],
          ["log", ROOM_BYTES],
          ["copy", ROOM_BYTES],
        ]),
      );
      expect(named).toEqual([]);
      expect(openIn(folder)).toEqual(new Map());
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
