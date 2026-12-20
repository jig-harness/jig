import * as fs from "node:fs";
import { expect, spyOn, test } from "bun:test";
import { isAlive } from "./session.ts";

test("a missing PID cannot prove a process is gone", () => {
  expect(() => isAlive(undefined)).toThrow("expected a positive integer PID");
});

test.skipIf(process.platform !== "linux").each(["ENOENT", "ESRCH"])(
  "a process reaped during the stat check is gone (%s)",
  (code) => {
    // Model a live PID that disappears when its stat file is read.
    using read = spyOn(fs, "readFileSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("process was reaped"), { code });
    });

    expect(isAlive(process.pid)).toBe(false);
    expect(read).toHaveBeenCalledWith(`/proc/${process.pid}/stat`, "utf8");
  },
);
