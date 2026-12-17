import { expect, test } from "bun:test";
import { exitProblem } from "./exit-status.ts";

test("a timeout, a signal and an exit code are told apart", () => {
  expect(exitProblem("x", { exitCode: 0 })).toBeUndefined();
  expect(exitProblem("x", { exitCode: 3 })).toBe("x exited 3");
  expect(exitProblem("x", { exitCode: null, signalCode: "SIGKILL" })).toBe(
    "x was ended by SIGKILL",
  );
  expect(
    exitProblem("x", { exitCode: null, exitedDueToTimeout: true }, 50),
  ).toBe("x did not finish within 50 ms and was killed");
});
