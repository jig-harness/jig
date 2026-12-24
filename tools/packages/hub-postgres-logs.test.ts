import { expect, test } from "bun:test";
import { fromFirstLoss, standbyProblem } from "./hub-postgres-logs.ts";

const SLOT = "sb|t|reserved";

test("a streaming synchronous standby with its WAL kept is no problem", () => {
  expect(standbyProblem("sb|streaming|sync", SLOT)).toBeUndefined();
});

test("a standby that is not streaming is named with its state and slot", () => {
  expect(standbyProblem("", "sb|f|extended")).toBe(
    "the synchronous standby sb is not streaming: not connected to the primary; its slot sb is inactive, WAL extended",
  );
  expect(standbyProblem("sb|catchup|async", "sb|t|reserved")).toBe(
    "the synchronous standby sb is not streaming: catchup, async; its slot sb is active, WAL reserved",
  );
  expect(standbyProblem("sb|streaming|sync", "")).toBe(
    "the synchronous standby sb is not streaming: streaming, sync; it has no replication slot",
  );
});

test("a slot whose WAL the primary removed says the standby cannot catch up", () => {
  expect(standbyProblem("", "sb|f|lost")).toBe(
    "the synchronous standby sb is not streaming: not connected to the primary; its slot sb is inactive, WAL lost: the primary removed WAL the standby still needs, so it cannot catch up",
  );
});

test("a primary that gives no answer is named", () => {
  expect(standbyProblem(undefined, undefined)).toBe(
    "the synchronous standby sb is not streaming: the primary gave no answer",
  );
});

const lines = (n: number, text = "checkpoint complete") =>
  Array.from({ length: n }, (_, i) => `${text} ${i}`);

test("the log is shown from the first loss of the connection on", () => {
  const log = [
    ...lines(300),
    "FATAL:  could not receive data from WAL stream: server closed the connection unexpectedly",
    ...lines(5, "LOG:  waiting for WAL"),
  ].join("\n");
  const shown = fromFirstLoss(log);
  expect(shown.split("\n")[0]).toContain(
    "could not receive data from WAL stream",
  );
  expect(shown.split("\n")).toHaveLength(6);
});

test("the primary's removal of a needed segment counts as a loss", () => {
  const log = [
    ...lines(3),
    "ERROR:  requested WAL segment 000000010000000000000041 has already been removed",
    "STATEMENT:  START_REPLICATION SLOT sb 0/41000000 TIMELINE 1",
  ].join("\n");
  expect(fromFirstLoss(log).split("\n")[0]).toContain(
    "has already been removed",
  );
});

test("a log without a loss shows its last lines", () => {
  const shown = fromFirstLoss(lines(150).join("\n")).split("\n");
  expect(shown).toHaveLength(100);
  expect(shown[99]).toBe("checkpoint complete 149");
});

test("a long log after the loss keeps its start and end and says what it left out", () => {
  const log = [
    "LOG:  terminating walreceiver due to timeout",
    ...lines(1000, "FATAL:  could not connect to the primary server"),
  ].join("\n");
  const shown = fromFirstLoss(log).split("\n");
  expect(shown[0]).toBe("LOG:  terminating walreceiver due to timeout");
  expect(shown).toContain("... 751 lines left out ...");
  expect(shown.at(-1)).toBe(
    "FATAL:  could not connect to the primary server 999",
  );
  expect(shown).toHaveLength(200 + 1 + 50);
});
