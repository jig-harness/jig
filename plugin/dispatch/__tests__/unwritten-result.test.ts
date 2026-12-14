/**
 * The evidence of an unwritten end: only the file of the record's own token
 * digest counts, so a file another token wrote neither counts nor keeps the
 * genuine pass's evidence out; and `jig dispatch result` keeps it only when
 * the state database itself failed, never for a code defect.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  removeUnwritten,
  unwrittenExitWitness,
  unwrittenIndex,
  unwrittenOf,
  writeUnwritten,
} from "../lib/unwritten-result.ts";
import { guardedResult } from "../result.ts";

const ID = "20261114T110000Z-aaaaaaaa";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-unwritten-"));
  roots.push(dir);
  return dir;
}

const files = (dir: string) =>
  existsSync(join(dir, "unwritten")) ? readdirSync(join(dir, "unwritten")) : [];

describe("the evidence of an unwritten end", () => {
  it("ignores a file another token wrote, and still keeps the genuine pass's", () => {
    const dir = root();
    expect(writeUnwritten(dir, ID, "not-the-token", "result", "refused")).toBe(
      true,
    );
    expect(unwrittenOf(dir, ID, "the-token")).toEqual({});
    expect(writeUnwritten(dir, ID, "the-token", "result", "refused")).toBe(
      true,
    );
    expect(unwrittenOf(dir, ID, "the-token")).toEqual({
      unwritten: expect.any(String),
    });
  });

  it("is removed with its record, every token's file, and a removal that fails stops nothing", () => {
    const dir = root();
    writeUnwritten(dir, ID, "the-token", "result", "refused");
    writeUnwritten(dir, ID, "not-the-token", "exit", "refused");
    removeUnwritten(dir, [ID]);
    expect(files(dir)).toEqual([]);
    const blocked = root();
    writeFileSync(join(blocked, "unwritten"), "not a directory");
    expect(() => removeUnwritten(blocked, [ID])).not.toThrow();
  });
});

describe("jig dispatch result's guard", () => {
  it("keeps the evidence and exits 4 when the state database fails the write", async () => {
    const dir = root();
    const exit = await guardedResult(
      ID,
      "the-token",
      // SQLite's own error, as a refused write raises it.
      () =>
        new Database(":memory:").query("SELECT * FROM launches").all().length,
      dir,
    );
    expect(exit).toBe(4);
    expect(unwrittenOf(dir, ID, "the-token").unwritten).toBeString();
  });

  it("reports a code defect as one: no exit 4 and no evidence", async () => {
    const dir = root();
    const run = guardedResult(
      ID,
      "the-token",
      () => {
        throw new TypeError("undefined is not an object");
      },
      dir,
    );
    await expect(run).rejects.toThrow(TypeError);
    expect(files(dir)).toEqual([]);
  });

  it("witnesses cleanup only for an exit file of the record's own token", () => {
    const dir = root();
    writeUnwritten(dir, ID, "the-token", "result", "refused");
    expect(unwrittenExitWitness(dir, ID, "the-token")).toBe(false);
    writeUnwritten(dir, ID, "other-token", "exit", "refused");
    expect(unwrittenExitWitness(dir, ID, "the-token")).toBe(false);
    rmSync(join(dir, "unwritten"), { recursive: true });
    writeUnwritten(dir, ID, "the-token", "exit", "refused");
    expect(unwrittenExitWitness(dir, ID, "the-token")).toBe(true);
  });

  it("keeps result evidence while independently publishing the exit witness", () => {
    const dir = root();
    writeUnwritten(dir, ID, "the-token", "result", "refused result");
    writeUnwritten(dir, ID, "the-token", "exit", "refused exit");
    expect(unwrittenOf(dir, ID, "the-token")).toEqual({
      unwritten: expect.any(String),
    });
    expect(unwrittenExitWitness(dir, ID, "the-token")).toBe(true);
    expect(files(dir)).toHaveLength(2);
  });

  it("unwrittenIndex handles absent directory, regular file, and populated files identically to unindexed checks", () => {
    const empty = root();
    const emptyIdx = unwrittenIndex(empty);
    expect(emptyIdx?.size).toBe(0);
    expect(unwrittenOf(empty, ID, "the-token", emptyIdx)).toEqual({});
    expect(unwrittenExitWitness(empty, ID, "the-token", emptyIdx)).toBe(false);

    const fileDir = root();
    writeFileSync(join(fileDir, "unwritten"), "not a directory");
    const fileIdx = unwrittenIndex(fileDir);
    expect(fileIdx?.size).toBe(0);
    expect(unwrittenOf(fileDir, ID, "the-token", fileIdx)).toEqual({});

    const populated = root();
    writeUnwritten(populated, ID, "the-token", "result", "refused result");
    writeUnwritten(populated, ID, "the-token", "exit", "refused exit");
    const idx = unwrittenIndex(populated);
    expect(unwrittenOf(populated, ID, "the-token", idx)).toEqual(
      unwrittenOf(populated, ID, "the-token"),
    );
    expect(unwrittenExitWitness(populated, ID, "the-token", idx)).toBe(true);
    expect(unwrittenExitWitness(populated, ID, "wrong-token", idx)).toBe(false);
    expect(
      unwrittenOf(populated, "20261114T110000Z-bbbbbbbb", "the-token", idx),
    ).toEqual({});
  });
});
