import { expect, test } from "bun:test";
import type { ProcessRow } from "../plugin/shared/process-table.ts";
import {
  boundOutputHolders,
  parseLsofHolders,
} from "./dispatch-output-holders.ts";

test("an output pipe observation cannot authorize a reused PID", () => {
  const row: ProcessRow = {
    pid: 123,
    ppid: 1,
    pgid: 123,
    start: "Wed Dec 23 02:43:05 2026 [linux-start:100]",
    stat: "S",
    args: "sleep 60",
  };
  const reused = { ...row, start: row.start.replace(":100]", ":101]") };
  const unrelated = { ...row, pid: 124 };
  expect(
    boundOutputHolders(
      [row, unrelated],
      [row.pid],
      [row, unrelated],
      0,
      "linux",
    ),
  ).toEqual([row]);
  expect(boundOutputHolders([row], [row.pid], [reused], 0, "linux")).toEqual(
    [],
  );
});

test("second-resolution output holders must predate the first snapshot's second", () => {
  const snapshotStartedAt = Date.UTC(2026, 11, 23, 2, 43, 5, 500);
  const recent = {
    pid: 123,
    ppid: 1,
    pgid: 123,
    start: "Wed Dec 23 02:43:05 2026",
    stat: "S",
    args: "sleep 60",
  };
  const older = { ...recent, pid: 124, start: "Wed Dec 23 02:43:04 2026" };
  const rows = [recent, older];
  expect(
    boundOutputHolders(rows, [123, 124], rows, snapshotStartedAt, "darwin"),
  ).toEqual([older]);
});

test("lsof can report a holder along with an unrelated mount warning", () => {
  const paths = ["/tmp/test/stdout", "/private/tmp/test/stdout"];
  const warning = (mount: string) =>
    `lsof: WARNING: can't stat() nfs file system ${mount}
      Output information may be incomplete.
`;
  expect(parseLsofHolders(paths, "123\n", warning("/other"), 1)).toEqual([123]);
  expect(() =>
    parseLsofHolders(paths, "123\n", warning("/private/tmp"), 1),
  ).toThrow("could not enumerate output pipe holders");
  expect(() =>
    parseLsofHolders(paths, "123\n", warning("/other"), 1, "SIGKILL"),
  ).toThrow("could not enumerate output pipe holders");
});
