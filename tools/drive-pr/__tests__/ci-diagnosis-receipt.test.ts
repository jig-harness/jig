import {
  latestDiagnosedPark,
  parkTag,
  splitParkTag,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ci-actions.ts";
/**
 * The diagnosing repair pass's receipt, judged without a drive: what
 * `readDiagnosis` accepts from the report file, and what `judgeReceipt` makes
 * of a tracker issue key or an open park against the drive state. The
 * end-to-end wiring (repair, diagnose, spent budget) is pinned in
 * drive-pr-final-ci-diagnosis.test.ts and
 * drive-pr-final-ci-diagnosis-push.test.ts.
 */

import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DiagnosisReport,
  judgeReceipt,
  readDiagnosis,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/ci-diagnosis.ts";
import { driverRuntime } from "../../../packages/harness/src/skills/drive-pr/lib/driver/runtime.ts";
import { leadPark } from "../../../packages/harness/src/skills/drive-pr/lib/driver/stop-text.ts";
import { diagnosisStartedPrefix } from "../../../packages/harness/src/skills/drive-pr/lib/state/ci-actions.ts";
import { HUMAN_DECISION_CLASS } from "../../../packages/harness/src/skills/drive-pr/lib/state/rulings.ts";
import {
  type DriveState,
  freshState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";

const dir = mkdtempSync(join(tmpdir(), "ci-diagnosis-receipt-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let reports = 0;
/** `body` written as a report file; its path. */
function report(body: string): string {
  const path = join(dir, `report-${++reports}.json`);
  writeFileSync(path, body);
  return path;
}
const read = (value: unknown) => readDiagnosis(report(JSON.stringify(value)));

const HEAD = "a".repeat(40);
const FILING = "ci-diagnosis-filing";
const STARTED_AT = "2026-11-20T10:00:00.000Z";
const INCOMPLETE =
  "a diagnosis and either a tracker issue key or an open park key";

/** A drive state whose diagnosis of HEAD started at STARTED_AT, holding `parked`. */
function stateWith(parked: DriveState["parked"]): DriveState {
  return {
    ...freshState(999),
    ciActions: [
      {
        at: STARTED_AT,
        round: 1,
        action: "repair",
        detail: `${diagnosisStartedPrefix(HEAD)}code-quality-and-build`,
      },
    ],
    parked,
  };
}
const park = (overrides: Partial<DriveState["parked"][number]> = {}) => ({
  key: FILING,
  kind: "finding" as const,
  reason: "File the recurring CI cause as a tracker issue",
  round: 1,
  at: "2026-11-20T10:05:00.000Z",
  class: HUMAN_DECISION_CLASS,
  ...overrides,
});
const judge = (answer: DiagnosisReport | null, state: DriveState | null) =>
  judgeReceipt("999", answer, async () => state);

describe("readDiagnosis", () => {
  it("reads a diagnosis with a tracker issue key", () => {
    expect(
      read({ diagnosis: "the local gate ran no tests", issue: "#42" }),
    ).toEqual({
      diagnosis: "the local gate ran no tests",
      issue: "#42",
      parked: undefined,
      pushedHead: undefined,
    });
  });

  it("reads a diagnosis naming the filing it parked", () => {
    expect(read({ diagnosis: "done", parked: FILING })).toEqual({
      diagnosis: "done",
      issue: undefined,
      parked: FILING,
      pushedHead: undefined,
    });
  });

  it("refuses a malformed tracker issue key", () => {
    expect(
      read({ diagnosis: "the local gate ran no tests", issue: "not a key" }),
    ).toBeNull();
  });

  it("refuses a report with no issue key and no parked filing", () => {
    expect(read({ diagnosis: "done" })).toBeNull();
  });

  it("refuses a report naming both an issue key and a parked filing", () => {
    expect(
      read({ diagnosis: "done", issue: "#42", parked: FILING }),
    ).toBeNull();
  });

  it("refuses a park key spanning lines", () => {
    expect(read({ diagnosis: "done", parked: "a\nb" })).toBeNull();
  });

  it("refuses a park key the stored diagnosis would alter", () => {
    expect(read({ diagnosis: "done", parked: "ask a@b.example" })).toBeNull();
    expect(
      read({ diagnosis: "done", parked: "\u0001".repeat(150) }),
    ).toBeNull();
    expect(read({ diagnosis: "done", parked: FILING })).not.toBeNull();
  });

  it("refuses an empty diagnosis and a pushed head that is no commit", () => {
    expect(read({ diagnosis: "  ", issue: "#42" })).toBeNull();
    expect(
      read({ diagnosis: "done", issue: "#42", pushedHead: "main" }),
    ).toBeNull();
  });

  it("reads the stand-down and stale-head markers", () => {
    expect(read({ standDown: true })).toEqual({
      standDown: true,
      threads: [],
    });
    expect(read({ staleHead: true })).toEqual({ staleHead: true });
  });

  it("keeps the well-formed threads a stand-down names, at most 20", () => {
    expect(read({ standDown: true, threads: ["PRRT_a", "PRRT_b"] })).toEqual({
      standDown: true,
      threads: ["PRRT_a", "PRRT_b"],
    });
    expect(read({ standDown: true, threads: "PRRT_a" })).toEqual({
      standDown: true,
      threads: [],
    });
    expect(read({ standDown: true, threads: ["a b", 1, "PRRT_c"] })).toEqual({
      standDown: true,
      threads: ["PRRT_c"],
    });
    const many = Array.from({ length: 25 }, (_, i) => `PRRT_${i}`);
    expect(read({ standDown: true, threads: many })).toEqual({
      standDown: true,
      threads: many.slice(0, 20),
    });
  });

  it("refuses a stand-down carrying any other key", () => {
    expect(read({ standDown: true, reason: "review" })).toBeNull();
  });

  it("refuses a missing or unparsable report", () => {
    expect(readDiagnosis(join(dir, "absent.json"))).toBeNull();
    expect(readDiagnosis(report("not json"))).toBeNull();
  });
});

describe("judgeReceipt", () => {
  it("refuses an unreadable report with what a receipt must hold", async () => {
    const receipt = await judge(null, stateWith([]));
    expect(receipt).toEqual({ refused: expect.stringContaining(INCOMPLETE) });
  });

  it("prefixes the diagnosis with its tracker issue without reading the state", async () => {
    let reads = 0;
    const receipt = await judgeReceipt(
      "999",
      read({ diagnosis: "second try", issue: "#42" }),
      async () => {
        reads++;
        return null;
      },
    );
    expect(receipt).toEqual({
      text: "issue #42. second try",
      pushedHead: undefined,
      parked: false,
    });
    expect(reads).toBe(0);
  });

  it("keeps the diagnosis of a filing parked during this diagnosis", async () => {
    const receipt = await judge(
      read({ diagnosis: "the local gate ran no tests", parked: FILING }),
      stateWith([park()]),
    );
    expect(receipt).toEqual({
      text: `${parkTag(FILING)}no issue filed (parked for a person). the local gate ran no tests`,
      pushedHead: undefined,
      parked: true,
    });
  });

  it("keeps a review thread's park whether or not its thread is resolved", async () => {
    const answer = read({ diagnosis: "done", parked: FILING });
    expect(await judge(answer, stateWith([park({ kind: "thread" })]))).toEqual({
      text: `${parkTag(FILING)}no issue filed (parked for a person). done`,
      pushedHead: undefined,
      parked: true,
    });
  });

  it("refuses a park the drive does not hold", async () => {
    const answer = read({ diagnosis: "done", parked: FILING });
    for (const held of [[], [park({ key: "another-filing" })]])
      expect(await judge(answer, stateWith(held))).toEqual({
        refused: expect.stringContaining(
          `names park ${FILING}, but that key is not open in the drive's parked set`,
        ),
      });
  });

  it("keeps an open park of any class recorded before this diagnosis", async () => {
    const answer = read({
      diagnosis: "the ratchet needs a decision",
      parked: FILING,
    });
    for (const held of [
      park({ class: "rules" }),
      park({ class: "scope", at: "2026-11-20T09:59:59.000Z" }),
    ])
      expect(await judge(answer, stateWith([held]))).toEqual({
        text: `${parkTag(FILING)}no issue filed (parked for a person). the ratchet needs a decision`,
        pushedHead: undefined,
        parked: true,
      });
  });

  it("keeps an open park when no diagnosis of the head is recorded", async () => {
    const receipt = await judge(read({ diagnosis: "done", parked: FILING }), {
      ...stateWith([park()]),
      ciActions: [],
    });
    expect(receipt).toEqual({
      text: `${parkTag(FILING)}no issue filed (parked for a person). done`,
      pushedHead: undefined,
      parked: true,
    });
  });

  it("refuses a parked filing when the drive state cannot be read", async () => {
    const receipt = await judge(
      read({ diagnosis: "done", parked: FILING }),
      null,
    );
    expect(receipt).toEqual({
      refused: expect.stringContaining("the drive state could not be read"),
    });
  });

  it("passes the stand-down marker through", async () => {
    const marker = { standDown: true, threads: ["PRRT_a"] } as const;
    expect(
      await judge({ ...marker, threads: [...marker.threads] }, null),
    ).toEqual({
      standDown: true,
      threads: ["PRRT_a"],
    });
  });
});

describe("park tag", () => {
  it("round-trips a key and leaves untagged text alone", () => {
    const key = 'filing "with" quotes';
    expect(splitParkTag(`${parkTag(key)}rest`)).toEqual({ key, text: "rest" });
    expect(splitParkTag("rest")).toEqual({ key: null, text: "rest" });
  });
});

describe("latest diagnosed park", () => {
  const action = (head: string, detail: string) => ({
    at: STARTED_AT,
    round: 0,
    action: "repair" as const,
    detail: `diagnosis: head ${head}: ${detail}`,
  });
  it("names the park of the latest diagnosis whatever head it ran on", () => {
    const actions = [
      action("b".repeat(40), "untagged"),
      action(HEAD, `${parkTag(FILING)}parked`),
    ];
    expect(latestDiagnosedPark(actions)?.key).toBe(FILING);
  });
  it("names none when the latest diagnosis handed back no park", () => {
    expect(latestDiagnosedPark([action(HEAD, "plain")])?.key).toBeNull();
    expect(latestDiagnosedPark([])).toBeNull();
  });
});

describe("lead park of a stop", () => {
  const state = {
    ...freshState(1928),
    ciActions: [
      {
        at: "2026-01-01T00:00:00.000Z",
        round: 0,
        action: "repair" as const,
        detail: `diagnosis: head ${HEAD}: ${parkTag("old")}parked`,
      },
    ],
    parked: [
      { key: "gone", kind: "thread", reason: "gone?", round: 1 },
      { key: "old", kind: "thread", reason: "old?", round: 1 },
    ],
  } as unknown as DriveState;
  const stop = (parkKeys?: string[]) => {
    driverRuntime.stopProbe = {
      code: 8,
      state: "HITL_PARKED",
      reason: "parked",
      ...(parkKeys === undefined ? {} : { parkKeys }),
    };
  };
  afterEach(() => {
    driverRuntime.stopProbe = null;
  });

  it("prefers the diagnosed park while the stop waits on it", () => {
    stop(["gone", "old"]);
    expect(leadPark(state)?.key).toBe("old");
  });

  it("never selects a park the stop does not wait on", () => {
    stop(["gone"]);
    expect(leadPark(state)?.key).toBe("gone");
    stop(["old"]);
    expect(leadPark(state)?.key).toBe("old");
  });

  it("reads every park when the stop names none", () => {
    stop();
    expect(leadPark(state)?.key).toBe("old");
  });
});
