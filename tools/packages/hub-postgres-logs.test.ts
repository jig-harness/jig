import { expect, test } from "bun:test";
import { fromFirstLoss, standbyProblem } from "./hub-postgres-logs.ts";

// The answers have the shape the queries of showPostgresServers print, as a
// pair from start-hub-postgres.sh answered them.
const STREAMING = "sb|streaming|sync";
const KEPT = "sb|active|reserved";

test("a streaming synchronous standby whose slot keeps its WAL is no problem", () => {
  expect(standbyProblem(STREAMING, KEPT)).toBeUndefined();
  expect(standbyProblem(STREAMING, "sb|active|extended")).toBeUndefined();
});

test("a standby that is not streaming is named with its state and slot", () => {
  expect(standbyProblem("", "sb|inactive|extended")).toBe(
    "the synchronous standby sb is not streaming (not connected to the primary); its slot sb is inactive, WAL extended",
  );
  expect(standbyProblem("sb|catchup|async", KEPT)).toBe(
    "the synchronous standby sb is not streaming (catchup, async); its slot sb is active, WAL reserved",
  );
});

test("a streaming standby whose WAL is not kept is named too", () => {
  expect(standbyProblem(STREAMING, "")).toBe(
    "the synchronous standby sb streams (streaming, sync), but it has no replication slot",
  );
  expect(standbyProblem(STREAMING, "sb|inactive|reserved")).toBe(
    "the synchronous standby sb streams (streaming, sync), but its slot sb is inactive, WAL reserved",
  );
  expect(standbyProblem(STREAMING, "sb|active|unreserved")).toBe(
    "the synchronous standby sb streams (streaming, sync), but its slot sb is active, WAL unreserved: the next checkpoint may remove WAL the standby still needs",
  );
});

test("a slot whose WAL the primary removed says the standby cannot catch up", () => {
  expect(standbyProblem("", "sb|inactive|lost")).toBe(
    "the synchronous standby sb is not streaming (not connected to the primary); its slot sb is inactive, WAL lost: the primary removed WAL the standby still needs, so it cannot catch up",
  );
});

test("each question the primary did not answer is named, and each answer kept", () => {
  expect(standbyProblem(undefined, "sb|inactive|lost")).toBe(
    "the synchronous standby sb is not streaming (the primary gave no answer about its standby); its slot sb is inactive, WAL lost: the primary removed WAL the standby still needs, so it cannot catch up",
  );
  expect(standbyProblem(STREAMING, undefined)).toBe(
    "the synchronous standby sb streams (streaming, sync), but the primary gave no answer about its slot",
  );
  expect(standbyProblem(undefined, undefined)).toBe(
    "the synchronous standby sb is not streaming (the primary gave no answer about its standby); the primary gave no answer about its slot",
  );
});

const lines = (n: number, text = "checkpoint complete") =>
  Array.from({ length: n }, (_, i) => `${text} ${i}`);

test("the log is shown from the first loss of the connection on", () => {
  const after = [
    "FATAL:  could not receive data from WAL stream: server closed the connection unexpectedly",
    ...lines(5, "LOG:  waiting for WAL"),
  ];
  expect(fromFirstLoss([...lines(300), ...after].join("\n"))).toBe(
    after.join("\n"),
  );
});

test("the primary's removal of a needed segment and a dropped standby count as losses", () => {
  for (const loss of [
    "ERROR:  requested WAL segment 000000010000000000000041 has already been removed",
    "LOG:  unexpected EOF on standby connection",
  ]) {
    const after = [
      loss,
      "STATEMENT:  START_REPLICATION SLOT sb 0/41000000 TIMELINE 1",
    ];
    expect(fromFirstLoss([...lines(3), ...after].join("\n"))).toBe(
      after.join("\n"),
    );
  }
});

test("words of a loss inside a statement are no loss", () => {
  const log = [
    ...lines(150),
    "STATEMENT:  insert into notes values ('the file has already been removed')",
    ...lines(2),
  ];
  expect(fromFirstLoss(log.join("\n"))).toBe(log.slice(-100).join("\n"));
});

test("a log without a loss shows its last lines", () => {
  expect(fromFirstLoss(lines(150).join("\n"))).toBe(
    lines(150).slice(50).join("\n"),
  );
});

test("a long log after the loss keeps its start and end and says what it left out", () => {
  const after = [
    "LOG:  terminating walreceiver due to timeout",
    ...lines(1000, "FATAL:  could not connect to the primary server"),
  ];
  expect(fromFirstLoss(after.join("\n"))).toBe(
    [
      ...after.slice(0, 200),
      "... 751 lines left out ...",
      ...after.slice(-50),
    ].join("\n"),
  );
});
