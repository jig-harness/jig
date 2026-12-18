import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  checkDelivery,
  type WorkedDelivery,
} from "../../design/hub-storage/check-delivery.ts";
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
    ).toThrow(/totalMicros/);
  });

  test("rejects a duplicate report counted twice", () => {
    expect(
      variant((worked) => {
        worked.expected.cost.confirmedSubtotalMicros = 4_000_000;
      }),
    ).toThrow(/confirmedSubtotalMicros/);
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
  ])("rejects a drifted cell %s", (from, to, message) => {
    expect(text).toContain(from);
    expect(() => checkFactMatrix(db, text.replace(from, to))).toThrow(message);
  });
});
