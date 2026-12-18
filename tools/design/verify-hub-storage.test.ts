import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  checkDelivery,
  type WorkedDelivery,
} from "../../design/hub-storage/check-delivery.ts";
import {
  canonical,
  openHub,
} from "../../design/hub-storage/replay-delivery.ts";
import { checkFactMatrix } from "../../design/hub-storage/check-fact-matrix.ts";
import fixture from "../../design/hub-storage/fixtures/worked-delivery.json";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";

const root = resolve(import.meta.dir, "..", "..");
const storage = join(root, "design", "hub-storage");

test("storage checks, fact matrix and worked delivery replay pass", () => {
  const run = Bun.spawnSync(
    [process.execPath, "tools/design/verify-hub-storage.ts"],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(run, 0);
  const out = run.stdout.toString();
  expect(out).toContain("fact matrix:");
  expect(out).toMatch(/worked delivery: \d+ variations in \d+ replays/);
});

describe("worked delivery replay", () => {
  const variant = (change: (worked: WorkedDelivery) => void) => {
    const worked: WorkedDelivery = structuredClone(fixture);
    change(worked);
    return () => checkDelivery(worked);
  };

  test("rejects a missing bill shown as zero", () => {
    expect(
      variant((worked) => {
        worked.expected.cost.totalMicros = 0;
      }),
    ).toThrow(
      /expected [^\n]*"totalMicros":0[,}][^\n]*\n\s+actual [^\n]*"totalMicros":null[,}]/,
    );
  });

  test("rejects a duplicate report counted twice", () => {
    expect(
      variant((worked) => {
        worked.expected.cost.confirmedSubtotalMicros = 4_000_000;
      }),
    ).toThrow(
      /expected [^\n]*"confirmedSubtotalMicros":4000000[,}][^\n]*\n\s+actual [^\n]*"confirmedSubtotalMicros":3000000[,}]/,
    );
  });

  test("rejects a message its request schema refuses", () => {
    expect(
      variant((worked) => {
        const [first] = worked.stream;
        if (first)
          worked.stream.unshift({
            ...first,
            fixture: undefined,
            message: { kind: "work.result", v: 1, id: "bad", payload: {} },
          });
      }),
    ).toThrow(/must have required property/);
  });
});

describe("fact matrix", () => {
  const db = new Database(":memory:");
  db.exec(readFileSync(join(storage, "authority.sql"), "utf8"));
  db.exec(readFileSync(join(storage, "inventory.sql"), "utf8"));
  const text = readFileSync(join(storage, "fact-matrix.md"), "utf8");
  afterAll(() => db.close());

  test("every row ends in a closed decision", () => {
    const counts = checkFactMatrix(db, text);
    expect(Object.keys(counts).sort()).toEqual([
      "Deferred",
      "Local",
      "Stored",
      "Unsupported",
    ]);
  });

  test.each([
    ["`charge.conflicted`", "`charge.disputed`", /no column charge\.disputed/],
    [
      "runEvidence.charges[].revision`",
      "runEvidence.charges[].revisionNo`",
      /no wire field/,
    ],
    ["**Stored.** Totals", "**Kept.** Totals", /decision must start/],
    [
      "| A later report that changes the same run is disputed | None |",
      "| A later report that changes the same run is disputed | `observation.revision` |",
      /Deferred needs the location None/,
    ],
    [
      "`host.schema.json#workResultTerminalPayload.runEvidence.stage`, `observation.details` | **Stored.**",
      "None | **Stored.**",
      /Stored needs a location/,
    ],
    [
      "`host.schema.json#workResultTerminalPayload.runEvidence.stage`",
      "`sources.schema.json#workResultTerminalPayload.runEvidence.stage`",
      /is not carried by OP-HOST-07/,
    ],
    [
      "`sources.schema.json#trackerObservation.state`",
      "`sources.schema.json#forgeObservation.headSha`",
      /is not carried by OP-SRC-05/,
    ],
    [
      "`tracker`, `current` | An unseen item",
      "`tracker`, `repo` | An unseen item",
      /unknown access or retention/,
    ],
    [
      "**Stored.** Totals",
      "**StoredUnexpected.** Totals",
      /decision must start/,
    ],
  ])("rejects a drifted cell %s", (from, to, message) => {
    expect(text).toContain(from);
    expect(() => checkFactMatrix(db, text.replace(from, to))).toThrow(message);
  });

  test("rejects a fact listed twice in one table", () => {
    const row = text
      .split("\n")
      .find((line) => line.startsWith("| Review request |"));
    expect(row).toBeDefined();
    const doubled = text.replace(`${row}\n`, `${row}\n${row}\n`);
    expect(() => checkFactMatrix(db, doubled)).toThrow(
      /Review request: listed twice in one table/,
    );
  });
});

test("replay preserves granted times and earliest receipt times", () => {
  const ledger = structuredClone(fixture.ledger);
  const hub = openHub(ledger, fixture.epic, ledger.verifiedCharges);
  const message = {
    kind: "tracker.observed",
    v: 1,
    id: "m",
    payload: { idempotencyKey: "time-key", observations: [] },
  };
  hub.apply({ label: "late", at: 5000, caller: "c", message });
  hub.apply({ label: "early", at: 3000, caller: "c", message });
  hub.apply({ label: "redelivery", at: 4000, caller: "c", message });
  expect(
    hub.db
      .query(
        "SELECT received_ms FROM replay WHERE caller='c' AND operation='OP-SRC-05' AND retry_key='time-key'",
      )
      .get(),
  ).toEqual({ received_ms: 3000 });
  const attempts = hub.db
    .query(
      "SELECT work_id, attempt_no, granted_ms FROM attempt ORDER BY work_id, attempt_no",
    )
    .all() as { work_id: string; attempt_no: number; granted_ms: number }[];
  for (const attempt of attempts) {
    const expected = ledger.attempts.find(
      (a) => a.workId === attempt.work_id && a.attempt === attempt.attempt_no,
    );
    expect(attempt.granted_ms).toBe(expected ? expected.grantedAtMs : -1);
  }
  hub.db.close();
});

test("a payload hashes the same whatever order its properties arrive in", () => {
  expect(canonical({ a: 1, b: { c: [1, { d: 2, e: 3 }], f: null } })).toBe(
    canonical({ b: { f: null, c: [1, { e: 3, d: 2 }] }, a: 1 }),
  );
  expect(canonical({ a: [1, 2] })).not.toBe(canonical({ a: [2, 1] }));
});
