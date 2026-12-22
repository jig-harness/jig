import { afterAll, describe, expect, it } from "bun:test";
import {
  lutimesSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_RUN_COST,
  holderFile,
  readLockMetadata,
  recordedHolder,
} from "../resource-lock-waits.ts";

const scratch = mkdtempSync(join(tmpdir(), "jig-lock-waits-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const pid = process.pid;
const windows = process.platform === "win32";
/** Publish `lock` for this process as if at `seconds` past the epoch. */
function publish(lock: string, seconds: number): void {
  rmSync(lock, { force: true });
  if (windows) {
    writeFileSync(lock, String(pid));
    utimesSync(lock, seconds, seconds);
  } else {
    symlinkSync(String(pid), lock);
    lutimesSync(lock, seconds, seconds);
  }
}
/** Record a holder of `lock` whose `runCost` is the JSON text `cost`, as if at `seconds`. */
function record(lock: string, cost: string, seconds: number): void {
  rmSync(holderFile(lock), { force: true });
  writeFileSync(
    holderFile(lock),
    `{"pid":${pid},"host":"","start":"","workspace":"here","runCost":${cost}}`,
  );
  utimesSync(holderFile(lock), seconds, seconds);
}

describe("the run cost recorded beside a lock", () => {
  const lock = join(scratch, "decoded");
  for (const [cost, read] of [
    ["0.25", 0.25],
    [String(MAX_RUN_COST), MAX_RUN_COST],
    [String(MAX_RUN_COST + 1), null],
    ["1e999", null],
    ["0", null],
    ["-1", null],
    ['"0.25"', null],
    ["true", null],
    ["[0.25]", null],
    ["{}", null],
    ["null", null],
  ] as const)
    it(`reads ${cost} in a current record as ${read}`, () => {
      publish(lock, 1000);
      record(lock, cost, 1001);
      // The rest of the record stands, so only the cost was judged.
      expect(recordedHolder(lock, String(pid))).toMatchObject({
        workspace: "here",
        runCost: read,
      });
    });
});

describe("a lock that changes while its record is read", () => {
  it("does not lend the earlier holder's cost to the later one", () => {
    const lock = join(scratch, "republished");
    publish(lock, 1000);
    record(lock, "0.25", 1001);
    const seen = recordedHolder(lock, String(pid), (path) => {
      const old = readLockMetadata(path);
      publish(lock, 2000);
      record(lock, "8", 2001);
      return old;
    });
    expect(seen.runCost).toBeNull();
    expect(recordedHolder(lock, String(pid)).runCost).toBe(8);
  });

  it("dates a record by the file its values came from, not by its replacement", () => {
    const lock = join(scratch, "rerecorded");
    publish(lock, 2000);
    record(lock, "0.25", 1001);
    const seen = recordedHolder(lock, String(pid), (path) => {
      const leftover = readLockMetadata(path);
      record(lock, "8", 2001);
      return leftover;
    });
    expect(seen.runCost).toBeNull();
  });
});
