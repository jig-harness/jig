// One kept row for the runs of each attempt: what a report alone knows stays
// known when the report is gone, what nobody said stays unknown, and the first
// statement stands in whatever order the reports are heard or taken up.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { digestOf } from "../../packages/hub/src/storage/measurement/model.ts";
import { statementOf } from "../../packages/hub/src/storage/measurement/run-record.ts";
import { keptModel } from "../../packages/hub/src/storage/measurement/run-words.ts";
import { onPostgres } from "./hub-storage-fixture.ts";
import {
  bodyOf,
  counts,
  forgetRows,
  GPT,
  kept,
  OPUS,
  ownRun,
  proposal,
  PROPOSED,
  reopened,
  replaceBody,
  reportsOf,
  SAID,
  say,
  startedCases,
  terminal,
} from "./hub-kept-runs-fixture.ts";
import { journalTracker, settleLaunch } from "./hub-launch-fixture.ts";
import {
  ALPHA,
  BETA,
  DAY,
  type Delivery,
  digest,
  HOUR,
  type MeasuredHub,
  NOON,
  runOf,
  startedHub,
} from "./hub-measurement-fixture.ts";
import {
  checkNode,
  MINUTE,
  openThread,
  setupPull,
  WORK,
} from "./hub-storage-older-base-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

const execution = (durationMs: number) => ({
  executionMeta: {
    procedure: "implement",
    model: "model-a",
    exitCode: 0,
    durationMs,
  },
});

test("both reports of an attempt stay in one row when their evidence is gone", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  await say(
    m,
    proposal(ALPHA, {
      ...execution(5_000),
      runEvidence: ownRun(ALPHA, { coverage: "partial" }),
    }),
  );
  m.clock.ms += HOUR;
  await say(m, terminal());
  const rows = [
    {
      entity: "alpha",
      revision: 1,
      binding: '["repository"]',
      body: {
        version: 1,
        reports: [
          { ...PROPOSED, coverage: "partial", durationMs: 5_000 },
          { ...SAID, atMs: NOON + HOUR },
        ],
      },
    },
  ];
  expect(kept(f)).toEqual(rows);
  // The same report again, a day and the end of the evidence change nothing.
  await say(m, terminal(ALPHA, { completedAtMs: NOON + HOUR }));
  for (const days of [1, 28, 29, 40]) {
    m.clock.ms = NOON + days * DAY;
    await m.settle();
  }
  expect(f.db.query("SELECT 1 FROM token_line").all()).toEqual([]);
  expect(kept(f)).toEqual(rows);
});

test("the five kinds of tokens stay apart by model, and an unstated one is not zero", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  await say(
    m,
    terminal(ALPHA, {
      usage: {
        ...counts(
          {
            cacheReadTokens: 5,
            cacheWriteTokens: 40,
            reasoningTokens: 0,
          },
          { cacheReadTokens: 6, cacheWriteTokens: 2, reasoningTokens: 3 },
          { model: GPT, cacheReadTokens: 0 },
          // One of the lines of this model does not state its reasoning.
          { model: "claude-haiku-5-5", reasoningTokens: 4 },
          { model: "claude-haiku-5-5" },
        ),
        modelCalls: 0,
        longCacheWriteTokens: 30,
      },
    }),
  );
  await say(m, terminal(BETA, { usage: counts({}) }), BETA);
  expect(reportsOf(f)).toMatchObject([
    {
      calls: 0,
      longCacheWriteTokens: 30,
      tokens: {
        // Reasoning is a part of the output and not added to it.
        [OPUS]: [200, 20, 11, 42, 3],
        [GPT]: [100, 10, 0, null, null],
        "claude-haiku-5-5": [200, 20, null, null, null],
      },
    },
  ]);
  const [beta] = reportsOf(f, BETA) as object[];
  expect(beta).not.toHaveProperty("longCacheWriteTokens");
  expect(beta).not.toHaveProperty("calls");
});

test("a sum that no number can hold refuses no report and says why it is not known", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const most = Number.MAX_SAFE_INTEGER;
  const usage = counts(
    { inputTokens: most, cacheReadTokens: most },
    { inputTokens: 1, cacheReadTokens: 0 },
  );
  await say(m, terminal(ALPHA, { usage: { ...usage, inputTokens: most } }));
  const said = reportsOf(f) as object[];
  expect(said).toMatchObject([
    { tokens: { [OPUS]: ["too-large", 20, most, null, null] } },
  ]);
  // The row can be read again: another report leaves it as it is.
  await say(m, proposal());
  expect(bodyOf(f)).toEqual({
    version: 1,
    reports: [PROPOSED, ...said],
  });
});

test("a report that says nothing of its run is not taken for zero", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  await say(m, { outcome: "failed", runEvidence: undefined } as never);
  expect(bodyOf(f)).toEqual({
    version: 1,
    reports: [
      { kind: "terminal", atMs: NOON, outcome: "failed", coverage: "unknown" },
    ],
  });
});

test("nothing that a person could write, and no way to the lease, is in the row", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const person = "jane.doe@example.com";
  await say(
    m,
    terminal(ALPHA, {
      usage: counts(
        { model: person, provider: person, stage: person },
        { model: `claude-opus-5-6-${person}` },
        { model: "gpt-pro-jane" },
        { model: `${OPUS}[1m]` },
        { model: "unknown" },
      ),
      runEvidence: ownRun(ALPHA, { stage: person }),
      actorAttribution: { externalActorId: person },
    } as Partial<Parameters<typeof terminal>[1] & object>),
  );
  await say(m, proposal(ALPHA, { runEvidence: runOf(person) }));
  const text = JSON.stringify(kept(f));
  for (const secret of ["jane", ALPHA.leaseId, runner.hostId])
    expect(text).not.toContain(secret);
  expect(reportsOf(f)).toMatchObject([
    { kind: "proposal", run: expect.any(Number), stage: "other" },
    {
      kind: "terminal",
      run: 1,
      stage: "other",
      tokens: {
        other: [300, 30, null, null, null],
        [`${OPUS}[1m]`]: [100, 10, null, null, null],
        unknown: [100, 10, null, null, null],
      },
    },
  ]);
});

test("a model of Jig's own catalog keeps its name, and any other name is not kept", () => {
  const path = join(
    import.meta.dir,
    "../../packages/harness/src/models/catalog.yaml",
  );
  const { models } = Bun.YAML.parse(readFileSync(path, "utf8")) as {
    models: Record<
      string,
      {
        efforts?: { value: readonly string[] };
        suppliers: Record<string, { ids: readonly string[] }>;
      }
    >;
  };
  const names = Object.values(models).flatMap(({ efforts, suppliers }) => {
    const levels = efforts?.value ?? [];
    return Object.values(suppliers)
      .flatMap(({ ids }) => ids)
      .flatMap((id) => [
        id,
        `${id}[1m]`,
        ...levels
          // The names of some suppliers have the level in them already.
          .filter(() => !levels.some((level) => id.endsWith(`-${level}`)))
          .map((level) => `${id}-${level}`),
      ]);
  });
  expect(names.length).toBeGreaterThan(80);
  expect(names.filter((name) => keptModel(name) !== name)).toEqual([]);
  expect(keptModel(`${OPUS}-20261201`)).toBe(`${OPUS}-20261201`);
  for (const other of [
    "gpt-pro-anna",
    "gpt-6.2-sol-anna",
    "anna/gpt-6.2-sol",
    "claude-opus-5-6\nanna",
    "claude-opus-5-6-low-anna",
    "CLAUDE-OPUS-5-6",
    "",
  ])
    expect(keptModel(other)).toBe("other");
});

/** One statement of a run and another that contradicts it with an earlier end,
 * so a walk by the end of the runs meets the second one first. */
const firstOf = (work: Delivery) => terminal(work);
const secondOf = (work: Delivery) =>
  terminal(work, {
    usage: counts({ inputTokens: 1 }),
    completedAtMs: NOON - HOUR,
  });
const FIRST = firstOf(ALPHA);
const SECOND = secondOf(ALPHA);
const OF_SECOND = {
  tokens: { [OPUS]: [1, 10, null, null, null] },
  disputed: "later",
};
const dropEvidence = ({ db }: Fixture, { workId } = ALPHA) => {
  db.run(
    "DELETE FROM token_line WHERE event_id IN (SELECT event_id FROM observation WHERE work_id=?)",
    [workId],
  );
  db.run("DELETE FROM observation WHERE work_id=?", [workId]);
};

type Step = (f: Fixture, m: MeasuredHub, work: Delivery) => unknown;
const first: Step = (_f, m, work) => say(m, firstOf(work), work);
const second: Step = (_f, m, work) => say(m, secondOf(work), work);
const olderHub: Step = (f, _m, work) => forgetRows(f, work);
const evidenceGone: Step = (f, _m, work) => dropEvidence(f, work);
const isKept: Step = (f, _m, work) =>
  expect(reportsOf(f, work)).toMatchObject([{ disputed: "later" }]);
type Order = readonly [
  name: string,
  before: readonly Step[],
  after: readonly Step[],
  stands: object,
];

/** What is said before and after the evidence of the first part is trimmed. */
const ORDERS: readonly Order[] = [
  ["heard in their order", [], [first, second], SAID],
  ["heard with the first one again", [], [first, second, first], SAID],
  ["taken up together", [], [first, second, olderHub], SAID],
  [
    "the first one taken up after the second was heard",
    [],
    [first, olderHub, second, isKept],
    SAID,
  ],
  ["heard when the first one was trimmed", [first], [second], SAID],
  [
    "heard when nothing tells of the first one any more",
    [],
    [first, evidenceGone, second],
    SAID,
  ],
  [
    "heard when nobody has the first one any more",
    [first],
    [olderHub, second],
    OF_SECOND,
  ],
];
const isTrimmed = ([, before]: Order) => before.length > 0;
test.each([
  ["with all evidence", ORDERS.filter((one) => !isTrimmed(one))],
  ["after a part was trimmed", ORDERS.filter(isTrimmed)],
])(
  "the first statement of a run stands in every order, %s",
  async (_name, orders) => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    const cases = await startedCases(m, orders);
    for (const [work, [, before]] of cases)
      for (const step of before) await step(f, m, work);
    if (orders.some(isTrimmed)) {
      m.clock.ms += 29 * DAY;
      await m.settle();
      expect(f.db.query("SELECT 1 FROM token_line").all()).toEqual([]);
    }
    for (const [work, [, , after]] of cases)
      for (const step of after) await step(f, m, work);
    const next = await reopened(f, m);
    using _next = next.hub;
    await next.settle();
    const rows = kept(f);
    expect(rows).toHaveLength(orders.length);
    for (const [work, [name, , , stands]] of cases)
      expect({ name, reports: reportsOf(f, work) }).toMatchObject({
        name,
        reports: [{ disputed: "first", ...stands }],
      });
    // Nothing that is said again changes them.
    for (const [work] of cases) await say(next, secondOf(work), work);
    await next.settle();
    expect(kept(f)).toEqual(rows);
  },
);

test("the first statement takes its place back when the second differs in what no row keeps", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  const partial = { runEvidence: ownRun(ALPHA, { coverage: "unknown" }) };
  await say(m, terminal(ALPHA, partial));
  forgetRows(f);
  m.clock.ms += 2 * HOUR;
  const patchDigest = digest("1");
  await say(m, terminal(ALPHA, { ...partial, patchDigest }));
  const said = { ...SAID, coverage: "unknown" };
  expect(reportsOf(f)).toEqual([
    { ...said, atMs: NOON + 2 * HOUR, disputed: "later" },
  ]);
  const next = await reopened(f, m);
  using _next = next.hub;
  await next.settle();
  expect(reportsOf(f)).toEqual([{ ...said, disputed: "first" }]);
});

test("a count that is no count is not known, and leaves the row readable", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const usage = counts(
    { cacheReadTokens: -5, cacheWriteTokens: -1, reasoningTokens: 3 },
    { cacheReadTokens: 10, cacheWriteTokens: 1, reasoningTokens: 0 },
  );
  await say(m, terminal(ALPHA, { usage }));
  await say(m, proposal());
  expect(bodyOf(f)).toMatchObject({
    reports: [PROPOSED, { tokens: { [OPUS]: [200, 20, null, null, 3] } }],
  });
  expect(bodyOf(f)).not.toHaveProperty("lost");
});

test("a negative or broken count has no sum, alone or beside others", () => {
  for (const cached of [
    [1.5],
    [1.5, 0.5],
    [-1],
    [-5, 10],
    [Number.NaN],
    [null, 1],
  ]) {
    const report = {
      runId: null,
      occurredAtMs: NOON,
      observedAtMs: NOON,
      coverage: "complete",
      details: { resultKind: "terminal" },
    } as const;
    const lines = cached.map((cacheReadTokens) => ({
      model: OPUS,
      cacheReadTokens,
    }));
    expect(statementOf(report, lines, undefined).tokens).toEqual({
      [OPUS]: [null, null, null, null, null],
    });
  }
});

test("a longer list of models marks no row that has the name as another", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  await say(m, terminal());
  const earlier = {
    version: 1,
    reports: [{ ...SAID, tokens: { other: SAID.tokens[OPUS] } }],
  };
  replaceBody(f, JSON.stringify(earlier));
  const next = await reopened(f, m);
  using _next = next.hub;
  await next.settle();
  expect(bodyOf(f)).toEqual(earlier);
});

test("a third statement changes nothing when the evidence of a contradicted run is gone", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  await say(m, FIRST);
  await say(m, SECOND);
  const row = kept(f);
  expect(reportsOf(f)).toEqual([{ ...SAID, disputed: "first" }]);
  dropEvidence(f);
  await say(m, terminal(ALPHA, { usage: counts({ inputTokens: 7 }) }));
  expect(kept(f)).toEqual(row);
});

test("the first statement stands when upkeep meets it on a later page than the second", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  await say(m, FIRST);
  await say(m, SECOND);
  // More reports than one decision looks at end between the two.
  for (let n = 0; n < 26; n++) {
    const work = {
      ...ALPHA,
      workId: `between-${n}`,
      leaseId: n.toString(16).padStart(32, "0"),
    };
    await m.startAttempt(work, 1, [ALPHA.issue]);
    await say(m, terminal(work, { completedAtMs: NOON - HOUR / 2 }), work);
  }
  forgetRows(f);
  const next = await reopened(f, m);
  using _next = next.hub;
  await next.settle();
  expect(kept(f)).toHaveLength(27);
  expect(reportsOf(f)).toEqual([{ ...SAID, disputed: "first" }]);
});

test("two runs stay two when the digests of their names end alike", async () => {
  const names = ["part-111246", "part-149656"];
  const ends = names.map((name) => digestOf(name).slice(-8));
  expect(ends[0]).toBe(ends[1] ?? "");
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  for (const [n, name] of names.entries())
    await say(
      m,
      terminal(ALPHA, {
        usage: counts({ inputTokens: n + 1 }),
        runEvidence: runOf(name),
      }),
    );
  const runs = reportsOf(f) as { run: number; disputed?: string }[];
  expect(runs).toHaveLength(2);
  expect(new Set(runs.map(({ run }) => run)).size).toBe(2);
  for (const { run, disputed } of runs) {
    expect(Number.isSafeInteger(run)).toBe(true);
    expect(disputed).toBeUndefined();
  }
});

test("the first statement stands when the row had more reports than it takes", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  await say(m, FIRST);
  // Another run of the attempt is an entry of its own, up to eight of them.
  for (let n = 1; n < 9; n++)
    await say(m, terminal(ALPHA, { runEvidence: runOf(`run-${n}`) }));
  const full = bodyOf(f);
  const runs = reportsOf(f) as { run: number }[];
  expect(full?.reports).toHaveLength(8);
  expect(full).toMatchObject({ more: true });
  await m.settle();
  expect(bodyOf(f)).toEqual(full);
  await say(m, SECOND);
  const marked = {
    ...full,
    reports: runs.map((one) =>
      one.run === 1 ? { ...one, disputed: "first" } : one,
    ),
  };
  expect(bodyOf(f)).toEqual(marked);
  // An older Hub took in the contradiction and did not mark it.
  replaceBody(f, JSON.stringify(full));
  const next = await reopened(f, m);
  using _next = next.hub;
  await next.settle();
  expect(bodyOf(f)).toEqual(marked);
});

test("a report that is heard of again says nothing new", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  // Its host's clock is ahead, so the row has the time at which it was heard.
  const ahead = terminal(ALPHA, { completedAtMs: NOON + 2 * HOUR });
  await say(m, ahead);
  expect(reportsOf(f)).toEqual([SAID]);
  // Its evidence is gone by then, so the Hub takes it for a new report.
  dropEvidence(f);
  m.clock.ms += 3 * HOUR;
  await say(m, ahead);
  expect(reportsOf(f)).toEqual([SAID]);
});

const entry = (part: string) =>
  `{"reports":[{"atMs":1,"kind":"terminal",${part}}],"version":1}`;
const UNREADABLE = [
  ["{", '["repository"]'],
  ["", '["repository"]'],
  ["null", '["repository"]'],
  ['{"reports":[1],"version":1}', '["repository"]'],
  ['{"version":1}', '["repository"]'],
  ['{"reports":[{"atMs":"1","kind":"terminal"}],"version":1}', "[]"],
  [entry('"calls":1.5'), "[]"],
  [entry('"calls":null'), "[]"],
  [entry('"stage":7'), "[]"],
  [entry('"disputed":true'), "[]"],
  [entry('"longCacheWriteTokens":-1'), "[]"],
  [entry('"tokens":{"unknown":[1,2,3,4]}'), "[]"],
  [entry('"tokens":{"unknown":[1,2,3,4,"?"]}'), "[]"],
  ['{"isPartial":0,"reports":[],"version":1}', "[]"],
  [entry('"calls":1'), "{"],
  [entry('"calls":1'), "{}"],
  [entry('"calls":1'), '[""]'],
] as const;
test("an unreadable row is unreadable, never empty, and refuses no report", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  for (const [body, binding] of UNREADABLE) {
    forgetRows(f);
    dropEvidence(f);
    f.db.run(
      "INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body) VALUES ('work','run-record','alpha',1,?,?,?)",
      [binding, NOON, body],
    );
    await say(m, terminal());
    expect({ body, binding, rows: kept(f) }).toMatchObject({
      body,
      binding,
      rows: [
        {
          binding: '["repository"]',
          body: { version: 1, reports: [SAID], lost: true },
        },
      ],
    });
  }
  expect(UNREADABLE).toHaveLength(17);
});

test("a database that cannot write the row takes no report either", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  f.db.run(
    onPostgres
      ? "ALTER TABLE event_record ADD CONSTRAINT refused CHECK (family<>'run-record')"
      : `CREATE TRIGGER refused BEFORE INSERT ON event_record WHEN NEW.family='run-record'
          BEGIN SELECT RAISE(ABORT,'refused'); END`,
  );
  const answer = await m.report(ALPHA, terminal()).then(
    (said) => said.ok,
    () => false,
  );
  expect(answer).toBe(false);
  expect(
    f.db.query("SELECT 1 FROM observation WHERE work_id='alpha'").all(),
  ).toEqual([]);
});

test("stored reports that no row holds are taken up after a start", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  await say(m, proposal(ALPHA, execution(5_000)));
  await say(m, terminal());
  await say(m, terminal(BETA), BETA);
  await m.settle();
  const live = kept(f);
  expect(live).toHaveLength(2);
  // An older Hub kept no row of BETA's, and only one report of ALPHA's.
  f.db.run(
    "DELETE FROM event_record WHERE family='run-record' AND entity='beta'",
  );
  replaceBody(f, JSON.stringify({ version: 1, reports: [SAID] }));
  const next = await reopened(f, m);
  using _next = next.hub;
  await next.settle();
  expect(kept(f)).toEqual(live);
});

test("no stored report that cannot be read stops upkeep", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  const cases = await startedCases(m, [
    "details='{'",
    "details='null'",
    // It is JSON, but no text that the Hub may store.
    `details='{"outcome":"\\ud800","resultKind":"terminal"}'`,
    "boundary='{'",
    "attempt_no=-1",
  ]);
  for (const [work, damage] of cases) {
    await say(m, terminal(work), work);
    f.db.run(`UPDATE observation SET ${damage} WHERE work_id=?`, [work.workId]);
  }
  await say(m, terminal(BETA), BETA);
  forgetRows(f);
  const next = await reopened(f, m);
  using _next = next.hub;
  await next.settle();
  expect(kept(f).map(({ entity }) => entity)).toEqual(["beta"]);
});

test("launch and offer of the same attempt tell what a repair was for", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, {
    threads: [openThread()],
    checks: [checkNode("FAILURE")],
  });
  expect(await on.offer()).toMatchObject({ ok: true });
  expect(await on.claim()).toMatchObject({ ok: true });
  const leaseId = "round-lease-1";
  const m = { hub: on.hub() } as unknown as MeasuredHub;
  const evidence = f.db
    .query<{ evidence_rev: number }, [string]>(
      "SELECT evidence_rev FROM work_order WHERE work_id=?",
    )
    .get(WORK);
  await settleLaunch(m, journalTracker(), {
    workId: WORK,
    attempt: 1,
    leaseId,
    reservationId: "d".repeat(32),
    invocationId: "e".repeat(32),
    workflow: "review.respond",
    startedAtMs: on.now(),
    exitedAtMs: on.now() + MINUTE,
  });
  expect(
    await m.hub.recordWorkResult({
      id: "result",
      authorityGeneration: 1,
      nowMs: on.now(),
      hostId: runner.hostId,
      result: {
        idempotencyKey: "result",
        workId: WORK,
        attempt: 1,
        leaseId,
        resultKind: "terminal",
        outcome: "completed",
        evidenceRevision: Number(evidence?.evidence_rev),
        completedAtMs: on.now(),
        runEvidence: runOf(`run:${leaseId}`, { stage: "unknown" }),
      },
    }),
  ).toMatchObject({ ok: true });
  // The row has no purpose of its own, also when its host names no stage.
  const [row] = kept(f);
  expect(row).toMatchObject({ entity: WORK, revision: 1 });
  expect(row?.body.reports).toEqual([
    {
      kind: "terminal",
      run: 1,
      atMs: on.now(),
      outcome: "completed",
      billing: "metered",
    },
  ]);
  const launch = f.db
    .query<{ target_body: string }, [string, number]>(
      "SELECT target_body FROM effect WHERE work_id=? AND attempt_no=? AND effect_kind='launch'",
    )
    .get(row?.entity ?? "", row?.revision ?? 0);
  expect(JSON.parse(launch?.target_body ?? "")).toMatchObject({
    workflow: "review.respond",
  });
  // The offer that the attempt claimed has the comments and the failed checks.
  const offer = f.db
    .query<{ payload: string }, [string]>(
      "SELECT payload FROM offer WHERE work_id=? AND status='claimed'",
    )
    .get(row?.entity ?? "");
  expect(JSON.parse(offer?.payload ?? "")).toMatchObject({
    round: {
      task: "review.respond",
      points: [{ id: "thread-1" }],
      checks: [{ name: "gates" }],
    },
  });
});
