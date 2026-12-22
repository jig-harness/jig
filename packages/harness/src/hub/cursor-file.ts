import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { validCursor } from "./arguments.ts";

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

class InvalidWatchCursor extends Error {
  readonly code = "invalid-cursor";
}

async function load(path: string): Promise<string | undefined> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
  if (file === undefined) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 4098)
      throw new InvalidWatchCursor("Invalid cursor file");
    const buffer = Buffer.alloc(4099);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const cursor = buffer.toString("utf8", 0, bytesRead).replace(/\r?\n$/, "");
    if (!validCursor(cursor))
      throw new InvalidWatchCursor("Invalid cursor file");
    return cursor;
  } finally {
    await file.close();
  }
}

export async function watchCursorFile(path: string | undefined) {
  let saved = path === undefined ? undefined : await load(path);
  return {
    get cursor() {
      return saved;
    },
    async save(cursor: string): Promise<void> {
      if (path === undefined || saved === cursor) return;
      const tmp = join(
        dirname(path),
        `.${basename(path)}.${crypto.randomUUID()}.tmp`,
      );
      const file = await open(tmp, "wx", 0o600);
      try {
        try {
          await file.writeFile(`${cursor}\n`);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(tmp, path);
        saved = cursor;
      } finally {
        await rm(tmp, { force: true });
      }
    },
    async clear(): Promise<void> {
      if (
        path !== undefined &&
        saved !== undefined &&
        (await load(path)) === saved
      )
        await rm(path, { force: true });
      saved = undefined;
    },
  };
}
