import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { useDocument } from "./dom.ts";
import { checking, snapshot } from "./fixtures.ts";
import { setup } from "./health-case.ts";

useDocument();

const row = (number: number, reason: string): ViewerRowUpdate => ({
  ...checking,
  workId: `pull:github.com:11:${number}`,
  prNumber: number,
  reason,
});
const notRead = (since: string) =>
  `The forge gave no answer. Last asked 2026-01-02 08:00 UTC. Jig has not read the pull request since ${since} UTC. The next try is due after 2026-01-02 10:00 UTC.`;

function shown(rows: readonly ViewerRowUpdate[]) {
  const view = setup();
  try {
    view.change({
      view: {
        cursor: snapshot.cursor,
        streamSeq: snapshot.streamSeq,
        health: snapshot.health,
        rows: new Map(rows.map((entry) => [entry.workId, entry])),
        inbox: new Map(),
      },
    });
    return view.text();
  } finally {
    view.fleet.dispose();
  }
}

test("Health lists the pull requests Jig could not read, the longest wait first", () => {
  const text = shown([
    row(8, `${notRead("2026-01-02 08:30")} Its due repair round waits.`),
    row(7, notRead("2026-01-02 07:15")),
    row(9, "The forge gave no answer. Last asked 2026-01-02 08:00 UTC."),
  ]);
  const first = text.indexOf(
    "Not read since 2026-01-02 07:15 UTC. The next try is due after 2026-01-02 10:00 UTC.",
  );
  const second = text.indexOf("Not read since 2026-01-02 08:30 UTC.");
  expect(first).toBeGreaterThan(-1);
  expect(second).toBeGreaterThan(first);
  expect(text).toContain("#7");
  expect(text).not.toContain("#9");
  expect(text).not.toContain("Its due repair round waits");
});

test("Health says nothing of unread pull requests when all were read", () => {
  expect(shown([row(9, "Waiting for checks.")])).not.toContain(
    "Pull requests not read",
  );
});

test("a long list is cut and says how many more there are", () => {
  const rows = Array.from({ length: 23 }, (_, index) =>
    row(index + 1, notRead("2026-01-02 07:15")),
  );
  expect(shown(rows)).toContain("3 more are in Work.");
});
