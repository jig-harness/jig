import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  checkDelivery,
  deliveredTwice,
  type Expectation,
  type WorkedDelivery,
} from "../../design/hub-storage/check-delivery.ts";
import {
  canonical,
  openHub,
} from "../../design/hub-storage/replay-delivery.ts";
import { project } from "../../design/hub-storage/project-delivery.ts";
import { checkFactMatrix } from "../../design/hub-storage/check-fact-matrix.ts";
import fixture from "../../design/hub-storage/fixtures/worked-delivery.json";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { postgresAuthority } from "../../design/hub-storage/trial/consumed-time.ts";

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

/** Each `CREATE TRIGGER` statement's name, and whether it is PostgreSQL's native form. */
function triggerInventory(ddl: string): [string, boolean][] {
  return [...ddl.matchAll(/^CREATE TRIGGER (\w+)\b([^;]*)/gm)].map((m) => {
    const header = m[2] ?? "";
    const native =
      /\bEXECUTE (?:FUNCTION|PROCEDURE) \w+\(\)$/.test(header.trimEnd()) &&
      !/\bBEGIN\b/i.test(header);
    return [m[1] ?? "", native];
  });
}

describe("PostgreSQL form of the design schema", () => {
  const authority = readFileSync(join(storage, "authority.sql"), "utf8");

  test("every trigger is native, with none lost or added", () => {
    const postgres = postgresAuthority(authority);
    expect(postgres).not.toContain("RAISE(ABORT");
    const names = triggerInventory(authority).map(([name]) => name);
    expect(names.length).toBeGreaterThan(0);
    expect(triggerInventory(postgres)).toEqual(
      names.map((name) => [name, true]),
    );
  });

  test("a second SQLite trigger is left over and seen", () => {
    const extra = `${authority}
CREATE TRIGGER effect_extra
AFTER INSERT ON effect
BEGIN
  SELECT 1;
END;
`;
    expect(
      triggerInventory(postgresAuthority(extra)).filter(
        ([, native]) => !native,
      ),
    ).toEqual([["effect_extra", false]]);
  });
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

  test("rejects an order-dependent refusal its variation does not declare", () => {
    expect(
      variant((worked) => {
        const divergent = worked.cases.find(
          (one) => one.name === "divergent redelivery",
        );
        if (divergent) divergent.refusedAnyOf = [["check-b-divergent"]];
      }),
    ).toThrow(/divergent redelivery \([^)]+\) differs:\n\s+refused/);
  });

  test("replays a doubled variation whole and in every order it allows", () => {
    const arrivals = [1000, 2000].map((at) => ({
      label: `at-${at}`,
      at,
      caller: "c",
      message: { kind: "ci.observed", v: 1, id: `m${at}`, payload: {} },
    }));
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const one: Expectation = {
      name: "v",
      arrivals,
      verified: [],
      verdicts: worked.ledger.verdicts,
      offers: worked.ledger.offers,
      expected: worked.expected,
      ordered: false,
    };
    const twice = deliveredTwice(one);
    expect(twice.arrivals.map((arrival) => arrival.label)).toEqual([
      "at-1000",
      "at-2000",
      "at-1000",
      "at-2000",
    ]);
    expect(twice.ordered).toBe(false);
    expect(deliveredTwice({ ...one, ordered: true }).ordered).toBe(true);
    // Unordered streams replay in five orders, ordered ones in one; the
    // whole stream is also delivered twice in arrival order.
    const orders = (ordered: boolean | undefined) => (ordered ? 1 : 5);
    expect(checkDelivery(structuredClone(fixture)).replays).toBe(
      orders(false) +
        1 +
        fixture.cases.reduce((sum, c) => sum + 2 * orders(c.ordered), 0),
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
    ["**Stored.** Totals", "**Stored2.** Totals", /decision must start/],
    ["**Stored.** Totals", "**Stored-Other.** Totals", /decision must start/],
    [
      "`sources.schema.json#trackerObservation.state`",
      "`common.schema.json#subjectId`",
      /is not carried by OP-SRC-05/,
    ],
    [
      "| Code | Retention rule ([measurement horizons](README.md#facts-to-keep-from-cutover)) |",
      "| Code | Retention note |",
      /unexpected legend table/,
    ],
    [
      "| Code | Retention rule ([measurement horizons](README.md#facts-to-keep-from-cutover)) |",
      "| Code | Retention rulebook |",
      /unexpected legend table/,
    ],
    [
      "| Code | Retention rule ([measurement horizons](README.md#facts-to-keep-from-cutover)) |",
      "| Code | Retention rule (measurement horizons) |",
      /unexpected legend table/,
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

describe("storage regressions", () => {
  const accepted = (file: string) =>
    JSON.parse(
      readFileSync(
        join(root, "design", "hub-protocol", "fixtures", "accepted", file),
        "utf8",
      ),
    ) as {
      kind: string;
      v: number;
      id: string;
      payload: Record<string, unknown>;
    };
  const setPath = (target: unknown, path: string, value: unknown) => {
    const keys = path.split(".");
    const last = keys.pop() ?? "";
    let node = target as Record<string, unknown> | unknown[];
    for (const key of keys)
      node = (Array.isArray(node) ? node[Number(key)] : node[key]) as
        | Record<string, unknown>
        | unknown[];
    if (Array.isArray(node)) node[Number(last)] = value;
    else (node as Record<string, unknown>)[last] = value;
  };
  function arrivalsOf(
    worked: WorkedDelivery,
    extra: Record<string, unknown>[] = [],
    drop: string[] = [],
  ) {
    const dropped = new Set(drop);
    const byLabel = new Map<string, unknown>();
    const arrivals = [];
    for (const entry of [...worked.stream, ...extra] as unknown as Record<
      string,
      unknown
    >[]) {
      const label = String(entry.label);
      if (dropped.has(label)) continue;
      const base = entry.message
        ? entry.message
        : entry.fixture
          ? accepted(String(entry.fixture))
          : byLabel.get(String(entry.from));
      const message = structuredClone(base) as Record<string, unknown>;
      for (const [path, value] of Object.entries(
        (entry.set ?? {}) as Record<string, unknown>,
      ))
        setPath(message, path, value);
      byLabel.set(label, message);
      arrivals.push({
        label,
        at: Number(entry.at),
        caller: String(entry.caller),
        message,
      });
    }
    return arrivals as {
      label: string;
      at: number;
      caller: string;
      message: {
        kind: string;
        v: number;
        id: string;
        payload: Record<string, unknown>;
      };
    }[];
  }
  const projection = (
    worked: WorkedDelivery,
    arrivals: ReturnType<typeof arrivalsOf>,
    ledger = worked.ledger,
  ) => {
    const hub = openHub(
      structuredClone(ledger),
      worked.epic,
      ledger.verifiedCharges,
    );
    for (const arrival of arrivals) {
      hub.apply(arrival as never);
    }
    const result = project(hub, {
      ...worked,
      requiredChecks: ledger.requiredChecks,
      verified: ledger.verifiedCharges,
    });
    hub.db.close();
    return result;
  };

  test("a complete tracker report that omits a kept event withholds scope", () => {
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const done = worked.stream.find((entry) => entry.label === "done");
    expect(done).toBeDefined();
    const message = (
      done as unknown as {
        message: {
          payload: {
            observations: {
              deliveryHistory: { events: { eventId: string }[] };
            }[];
          };
        };
      }
    ).message;
    const history = message.payload.observations[0]?.deliveryHistory;
    expect(history).toBeDefined();
    if (history)
      history.events = history.events.filter(
        (event) => event.eventId !== "scope-1",
      );
    const result = projection(worked, arrivalsOf(worked));
    expect(result.scope.current).toBeNull();
    expect(result.scope.revisions.map((r) => r.event)).toEqual([
      "scope-1",
      "scope-2",
    ]);
    expect(result.acceptance).toBeNull();
  });

  test("a conflicting newest scope observation withholds the current scope", () => {
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const conflict = {
      label: "scope-conflict",
      at: 5_402_000,
      caller: "connector",
      message: {
        kind: "tracker.observed",
        v: 1,
        id: "scope-conflict",
        payload: {
          idempotencyKey: "scope-conflict",
          observations: [
            {
              sourceInstanceId: "tracker",
              itemId: "item",
              sourceRevision: 4,
              observedAtMs: 5_401_000,
              state: "Done",
              deliveryHistory: {
                coverage: "complete",
                events: [
                  {
                    eventId: "entered",
                    revision: 1,
                    occurredAtMs: 1000,
                    eventKind: "workflow",
                    state: "Todo",
                  },
                  {
                    eventId: "scope-1",
                    revision: 1,
                    occurredAtMs: 1001,
                    eventKind: "scope",
                    criteriaDigest:
                      "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    actor: "planner",
                    reason: "initial delivery scope",
                    requiredPulls: [
                      { forgeId: "forge", repo: "sample/app", prNumber: 1 },
                    ],
                  },
                  {
                    eventId: "scope-2",
                    revision: 1,
                    occurredAtMs: 1201000,
                    eventKind: "scope",
                    criteriaDigest:
                      "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                    actor: "planner",
                    reason: "changed required pulls",
                    requiredPulls: [
                      { forgeId: "forge", repo: "sample/app", prNumber: 2 },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    };
    const result = projection(worked, [...arrivalsOf(worked, [conflict])]);
    expect(result.scope.current).toBeNull();
    expect(result.disputed).toContain(`scope-conflict ["history","scope-2"]`);
  });

  test("a complete approval report that omits a kept event withholds forge approval only", () => {
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const result = projection(
      worked,
      arrivalsOf(worked, [
        {
          label: "approval-e-on-pr1",
          at: 4_683_000,
          caller: "connector",
          fixture: "delivery-merge.json",
          set: {
            id: "approval-e-on-pr1",
            "payload.idempotencyKey": "approval-e-on-pr1",
            "payload.observations.0.sourceRevision": 9,
            "payload.observations.0.observedAtMs": 4_682_000,
            "payload.observations.0.approvalEvidence": {
              baseRef: "main",
              forgeDecision: "approved",
              coverage: "complete",
              events: [
                {
                  eventId: "review-e",
                  revision: 1,
                  occurredAtMs: 4_681_000,
                  action: "approved",
                  reviewId: "re",
                  actorId: "reviewer",
                  actorKind: "bot",
                  reviewerId: "reviewer",
                  reviewerKind: "bot",
                  reviewedHeadSha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
                },
              ],
            },
          },
        },
      ]),
    );
    expect(result.reviews.coveringCurrentHead["forge:sample/app#1"]).toEqual([
      "item/2",
    ]);
  });

  test("a later forge report without approval evidence withholds forge approval", () => {
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const complete = {
      label: "approval-b-on-pr1",
      at: 4_683_000,
      caller: "connector",
      fixture: "delivery-merge.json",
      set: {
        id: "approval-b-on-pr1",
        "payload.idempotencyKey": "approval-b-on-pr1",
        "payload.observations.0.sourceRevision": 9,
        "payload.observations.0.observedAtMs": 4_682_000,
        "payload.observations.0.approvalEvidence": {
          baseRef: "main",
          forgeDecision: "approved",
          coverage: "complete",
          events: [
            {
              eventId: "review-a",
              revision: 1,
              occurredAtMs: 1_801_000,
              action: "changes-requested",
              reviewId: "ra",
              actorId: "reviewer",
              actorKind: "bot",
              reviewerId: "reviewer",
              reviewerKind: "bot",
              reviewedHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            },
            {
              eventId: "review-b",
              revision: 1,
              occurredAtMs: 4_681_000,
              action: "approved",
              reviewId: "rb",
              actorId: "reviewer",
              actorKind: "bot",
              reviewerId: "reviewer",
              reviewerKind: "bot",
              reviewedHeadSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            },
          ],
        },
      },
    };
    const silent = {
      label: "silent-on-pr1",
      at: 4_685_000,
      caller: "connector",
      fixture: "delivery-merge.json",
      set: {
        id: "silent-on-pr1",
        "payload.idempotencyKey": "silent-on-pr1",
        "payload.observations.0.sourceRevision": 10,
        "payload.observations.0.observedAtMs": 4_684_000,
      },
    };
    const known = projection(worked, arrivalsOf(worked, [complete]));
    expect(known.reviews.coveringCurrentHead["forge:sample/app#1"]).toEqual([
      "forge review-b",
      "item/2",
    ]);
    const unknown = projection(worked, arrivalsOf(worked, [complete, silent]));
    expect(unknown.reviews.coveringCurrentHead["forge:sample/app#1"]).toEqual([
      "item/2",
    ]);
  });

  test("a CI correction at the highest revision wins and disputes withhold it", () => {
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const ci = (
      label: string,
      revision: number,
      status: string,
      at: number,
      provider = "github-actions",
      sourceInstanceId = "ci",
      headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      runId = "ci-1",
    ) => ({
      label,
      at,
      caller: "connector",
      message: {
        kind: "ci.observed",
        v: 1,
        id: label,
        payload: {
          idempotencyKey: label,
          observations: [
            {
              sourceInstanceId,
              repo: "sample/app",
              provider,
              runId,
              runAttempt: 1,
              headSha,
              checkName: "test",
              sourceRevision: revision,
              observedAtMs: 3_302_000,
              status,
            },
          ],
        },
      },
    });
    const corrected = projection(worked, [
      ...arrivalsOf(worked, [ci("ci-pr1-corrected", 2, "failed", 3_303_000)]),
    ]);
    expect(corrected.checksAtMerge["forge:sample/app#1"]).toBe("failed");
    const disputed = projection(worked, [
      ...arrivalsOf(worked, [
        ci("ci-pr1-rev2-failed", 2, "failed", 3_303_000),
        {
          ...ci("ci-pr1-rev2-passed", 2, "passed", 3_303_000),
          caller: "connector2",
        },
      ]),
    ]);
    expect(disputed.checksAtMerge["forge:sample/app#1"]).toBeNull();
    const otherProvider = projection(worked, [
      ...arrivalsOf(worked, [
        ci("ci-pr1-other", 1, "failed", 3_303_000, "other-provider"),
      ]),
    ]);
    expect(otherProvider.checksAtMerge["forge:sample/app#1"]).toBeNull();
    // A correction moving the run to another head leaves the merged head
    // without that check rather than crediting the older revision.
    const moved = projection(worked, [
      ...arrivalsOf(worked, [
        ci(
          "ci-pr1-moved",
          2,
          "passed",
          3_303_000,
          "github-actions",
          "ci",
          "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        ),
      ]),
    ]);
    expect(moved.checksAtMerge["forge:sample/app#1"]).toBeNull();
    // Another run disputed at its highest revision between the merged head
    // and another head withholds the check in either arrival order.
    const between = [
      ci(
        "ci-2-merged-head",
        2,
        "passed",
        3_303_000,
        "github-actions",
        "ci",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "ci-2",
      ),
      {
        ...ci(
          "ci-2-other-head",
          2,
          "passed",
          3_303_000,
          "github-actions",
          "ci",
          "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
          "ci-2",
        ),
        caller: "connector2",
      },
    ];
    setPath(
      between[0]?.message,
      "payload.observations.0.observedAtMs",
      3_301_000,
    );
    setPath(
      between[1]?.message,
      "payload.observations.0.observedAtMs",
      3_303_000,
    );
    for (const order of [between, between.toReversed()])
      expect(
        projection(worked, arrivalsOf(worked, order)).checksAtMerge[
          "forge:sample/app#1"
        ],
      ).toBeNull();
    setPath(
      between[1]?.message,
      "payload.observations.0.observedAtMs",
      3_602_000,
    );
    for (const order of [between, between.toReversed()])
      expect(
        projection(worked, arrivalsOf(worked, order)).checksAtMerge[
          "forge:sample/app#1"
        ],
      ).toBe("passed");
  });

  test("a required check reported only by another source stays unknown", () => {
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const impostor = {
      label: "ci-pr1-impostor",
      at: 3_303_000,
      caller: "connector",
      message: worked.stream.find((entry) => entry.label === "ci-pr1")?.message,
      set: {
        id: "ci-pr1-impostor",
        "payload.idempotencyKey": "ci-pr1-impostor",
        "payload.observations.0.sourceInstanceId": "other-ci",
        "payload.observations.0.provider": "other-provider",
      },
    };
    const kept = projection(worked, arrivalsOf(worked));
    expect(kept.checksAtMerge["forge:sample/app#1"]).toBe("passed");
    const alone = projection(
      worked,
      arrivalsOf(worked, [impostor], ["ci-pr1"]),
    );
    expect(alone.checksAtMerge["forge:sample/app#1"]).toBeNull();
  });

  test("a head subtotal counts a charge only at its folded revision", () => {
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const cost = accepted("delivery-check.json") as unknown as {
      payload: {
        runEvidence: { charges: Record<string, unknown>[] };
      };
    };
    const late = worked.stream.find(
      (entry) => entry.label === "late-review-a",
    ) as unknown as {
      message: {
        payload: { runEvidence: { charges: Record<string, unknown>[] } };
      };
    };
    expect(late).toBeDefined();
    late.message.payload.runEvidence.charges = [
      {
        provider: "engine",
        accountId: "bill",
        chargeId: "charge1",
        revision: 1,
        amountMicros: 1_000_000,
        currency: "USD",
        occurredAtMs: 1_861_000,
      },
    ];
    const correction = {
      label: "charge1-correction",
      at: 5_521_000,
      caller: "h1",
      fixture: "delivery-check.json",
      set: {
        id: "evidence-correction",
        "payload.idempotencyKey": "evidence-correction",
        "payload.runEvidence.charges": [
          {
            ...(cost.payload.runEvidence.charges[0] ?? {}),
            chargeId: "charge1",
            revision: 2,
            amountMicros: 1_500_000,
            occurredAtMs: 2_401_000,
          },
        ],
      },
    };
    const result = projection(worked, arrivalsOf(worked, [correction]));
    expect(result.reviewAttempts.A?.confirmedMicros).toBeNull();
    expect(result.reviewAttempts.B?.confirmedMicros).toBe(3_500_000);
  });

  test("a charge two heads report at one revision has no head subtotal", () => {
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const late = worked.stream.find(
      (entry) => entry.label === "late-review-a",
    ) as unknown as {
      message: {
        payload: { runEvidence: { charges: Record<string, unknown>[] } };
      };
    };
    expect(late).toBeDefined();
    const before = projection(worked, arrivalsOf(worked));
    expect(before.reviewAttempts.B?.confirmedMicros).toBe(3_000_000);
    // The same charge1 revision 1 payload B's attempt already reports.
    late.message.payload.runEvidence.charges = [
      {
        provider: "engine",
        accountId: "bill",
        chargeId: "charge1",
        revision: 1,
        amountMicros: 1_000_000,
        currency: "USD",
        occurredAtMs: 2_401_000,
      },
    ];
    const result = projection(worked, arrivalsOf(worked));
    expect(result.reviewAttempts.A?.confirmedMicros).toBeNull();
    expect(result.reviewAttempts.B?.confirmedMicros).toBeNull();
    expect(result.cost.confirmedSubtotalMicros).toBe(
      before.cost.confirmedSubtotalMicros,
    );
  });

  test("acceptance time is the verdict settlement time", () => {
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const ledger = structuredClone(worked.ledger);
    const [verdict] = ledger.verdicts;
    expect(verdict).toBeDefined();
    if (verdict) verdict.settledAtMs = 6_001_000;
    const result = projection(worked, arrivalsOf(worked), ledger);
    expect(result.acceptance).toEqual({
      coversCurrentScope: true,
      minute: 100,
    });
    expect(result.commitmentToAcceptanceMinutes).toBe(100);
  });

  test("the verdict in force is the one settled last", () => {
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const ledger = structuredClone(worked.ledger);
    const [verdict] = ledger.verdicts;
    expect(verdict).toBeDefined();
    if (verdict) verdict.settledAtMs = 5_403_000;
    // A second acceptance task for the older scope completes later but its
    // verdict settles before the current one.
    ledger.work.push({ workId: "accept-old", kind: "accept" });
    ledger.attempts.push({
      workId: "accept-old",
      attempt: 1,
      host: "h1",
      leaseId: "77777777777777777777777777777777",
      generation: 1,
      grantedAtMs: 5_000_000,
    });
    ledger.offers.push({
      ...(ledger.offers[0] as (typeof ledger.offers)[number]),
      workId: "accept-old",
    });
    ledger.verdicts.push({
      workId: "accept-old",
      evidenceRevision: 5,
      disposition: "accepted",
      settledAtMs: 5_402_000,
    });
    const old = {
      label: "accept-old",
      at: 5_403_500,
      caller: "h1",
      message: {
        kind: "work.result",
        v: 1,
        id: "accept-old",
        payload: {
          idempotencyKey: "accept-old",
          workId: "accept-old",
          attempt: 1,
          leaseId: "77777777777777777777777777777777",
          resultKind: "terminal",
          outcome: "completed",
          evidenceRevision: 5,
          completedAtMs: 5_402_500,
        },
      },
    };
    const result = projection(worked, arrivalsOf(worked, [old]), ledger);
    expect(result.acceptance).toEqual({
      coversCurrentScope: true,
      minute: 90,
    });
  });

  test("a conflicting observation dispute names every arrival label", () => {
    const worked = structuredClone(fixture) as unknown as WorkedDelivery;
    const message = (label: string, state: string) => ({
      label,
      at: 5_402_000,
      caller: "connector",
      message: {
        kind: "tracker.observed",
        v: 1,
        id: label,
        payload: {
          idempotencyKey: label,
          observations: [
            {
              sourceInstanceId: "tracker",
              itemId: "item",
              sourceRevision: 5,
              observedAtMs: 5_402_000,
              state,
              deliveryHistory: {
                coverage: "complete",
                events: [
                  {
                    eventId: "fresh",
                    revision: 1,
                    occurredAtMs: 1000,
                    eventKind: "workflow",
                    state,
                  },
                ],
              },
            },
          ],
        },
      },
    });
    const run = (entries: unknown[]) => {
      const hub = openHub(
        structuredClone(worked.ledger),
        worked.epic,
        worked.ledger.verifiedCharges,
      );
      for (const entry of entries) hub.apply(entry as never);
      const result = project(hub, {
        ...worked,
        requiredChecks: worked.ledger.requiredChecks,
        verified: worked.ledger.verifiedCharges,
      });
      hub.db.close();
      return result;
    };
    const first = run([message("one", "Todo"), message("two", "Done")]);
    const second = run([message("two", "Done"), message("one", "Todo")]);
    expect(first.disputed).toEqual(second.disputed);
    expect(first.disputed).toHaveLength(2);
    // A repeated payload is named too, whatever order the reports came in.
    const repeated = run([
      message("one", "Todo"),
      message("two", "Todo"),
      message("three", "Done"),
    ]);
    const reordered = run([
      message("three", "Done"),
      message("one", "Todo"),
      message("two", "Todo"),
    ]);
    expect(repeated.disputed).toEqual(reordered.disputed);
    expect(repeated.disputed).toHaveLength(3);
  });
});
