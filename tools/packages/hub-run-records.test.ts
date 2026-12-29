import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  type Sight,
  sightOf,
} from "../../packages/hub/src/storage/measurement/boundary.ts";
import { purgeObject } from "../../packages/hub/src/storage/measurement/erased.ts";
import { readRunRecords } from "../../packages/hub/src/storage/measurement/run-records.ts";
import { migrateHub } from "../../packages/hub/src/storage/schema.ts";

const ISSUE = "issue:github.com:1001:10";
const PULL = "pull:github.com:1001:41";
const PARTITION = 'repo:["github.com","1001"]';
const MODEL = "claude-opus-5-5";
const ROUTE = {
  runner: "private-runner",
  tier: "standard",
  effort: "medium",
  supplier: "anthropic",
};
let invocations = 0;

function order(db: Database, workId: string) {
  db.run(
    `INSERT OR IGNORE INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
    VALUES ('work',?,?,1,1,1,'{}')`,
    [workId, workId],
  );
}

function launch(
  db: Database,
  workId: string,
  attempt: number,
  workflow: string,
  options: {
    terminal?: string;
    route?: Record<string, string> | null;
    started?: boolean;
  } = {},
) {
  order(db, workId);
  db.run(
    `INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms)
    VALUES('work',?,?,'private-host','boot',1,?,999999,?,1)`,
    [
      workId,
      attempt,
      `${workId}-${attempt}`,
      options.terminal ?? "released:completed",
    ],
  );
  invocations += 1;
  const route = options.route === undefined ? ROUTE : options.route;
  db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
    VALUES ('work',?,?,?,?, 'launch',?,'digest',999999,'settled',?,90)`,
    [
      `${workId}-${attempt}`,
      workId,
      attempt,
      String(invocations).padStart(32, "0"),
      JSON.stringify({
        model: MODEL,
        workflow,
        ...(route ? { route } : {}),
      }),
      JSON.stringify(
        options.started === false
          ? {}
          : {
              startedAtMs: 100 + attempt,
              appliedProof: { exitedAtMs: 60_100 + attempt },
            },
      ),
    ],
  );
}

function openPull(db: Database, workId: string, attempt: number, pull: number) {
  invocations += 1;
  db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
    VALUES('work',?,?,?,?,'forge.write',?,'digest',999999,'confirmed-applied',?,300)`,
    [
      `opened-${workId}-${attempt}`,
      workId,
      attempt,
      String(invocations).padStart(32, "0"),
      JSON.stringify({ action: "pr-open", repo: "example/app" }),
      JSON.stringify({ appliedProof: { forgeRecordId: String(pull) } }),
    ],
  );
}

function settle(db: Database, pull: number, outcome = "merged") {
  const entity = JSON.stringify(["pull", pull]);
  db.run(
    `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES (?,'pull-settlement',?,1,?,500000,?)`,
    [
      PARTITION,
      entity,
      entity,
      JSON.stringify({ outcome, mergeSha: "a".repeat(40), version: 1 }),
    ],
  );
}

interface Line {
  model: string;
  input: number;
  output: number;
  cacheRead?: number | null;
  cacheWrite?: number | null;
}

function report(
  db: Database,
  workId: string,
  attempt: number,
  lines: readonly Line[],
  revision = 1,
) {
  const eventId = JSON.stringify(["result", workId, attempt, "terminal"]);
  db.run(
    `INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,work_id,attempt_no,run_id,details)
    VALUES('work','host',?,?,'b',200,200,'complete',?,?,?,'{}')`,
    [eventId, revision, workId, attempt, `run-${workId}-${attempt}`],
  );
  for (const [ordinal, line] of lines.entries())
    db.run(
      `INSERT INTO token_line(p,source,event_id,revision,ordinal,provider,model,started_ms,ended_ms,
        input_tokens,output_tokens,cache_read,cache_write)
      VALUES('work','host',?,?,?,'anthropic',?,100,200,?,?,?,?)`,
      [
        eventId,
        revision,
        ordinal,
        line.model,
        line.input,
        line.output,
        line.cacheRead === undefined ? 0 : line.cacheRead,
        line.cacheWrite === undefined ? 0 : line.cacheWrite,
      ],
    );
}

function charge(
  db: Database,
  id: string,
  workId: string,
  amountMicros: number,
  currency = "USD",
) {
  db.run(
    `INSERT INTO charge(p,provider,account_id,charge_id,revision,binding,work_id,occurred_ms,amount_micro,currency)
    VALUES('work','anthropic','acct',?,1,'b',?,150,?,?)`,
    [id, workId, amountMicros, currency],
  );
}

/** A reader's sight as the caller resolves it from a current grant. */
const sees = (seen: (workRepos: readonly string[]) => boolean): Sight => ({
  covers: ["example/app"],
  visible: { names: ["example/app"], partitions: [] },
  of: (boundary) => (seen(boundary) ? "visible" : "mixed"),
  seesPartition: () => true,
});
const everything = sees(() => true);

const readOf =
  (db: Database, sight = everything) =>
  () =>
    readRunRecords(drizzle(db), sight, ISSUE, 600_000);

/** An issue picked up once, published at the first attempt, repaired twice
 * and merged. */
function delivered(db: Database) {
  launch(db, ISSUE, 1, "pickup");
  openPull(db, ISSUE, 1, 41);
  report(db, ISSUE, 1, [{ model: MODEL, input: 100, output: 20 }]);
  launch(db, PULL, 1, "ci.repair");
  launch(db, PULL, 2, "review.respond");
  report(db, PULL, 1, [{ model: MODEL, input: 0, output: 0 }]);
}

test("follows an issue through pickup, publication, two repairs and a verified merge", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  delivered(db);
  const read = readOf(db);
  const before = read();
  const [pickup] = before.runs;
  expect(pickup).toMatchObject({
    workId: ISSUE,
    attempt: 1,
    kind: "pickup",
    applied: {
      runner: "private-runner",
      tier: "standard",
      effort: "medium",
      supplier: "anthropic",
      model: MODEL,
    },
    observed: { models: [MODEL], evidence: "reported" },
    pull: { repo: "example/app", number: 41 },
    firstAttemptPublished: true,
    merge: null,
    repairRounds: 2,
    failure: null,
  });
  // The merge is not inferred from an ended attempt.
  expect(pickup?.unknown.merge).toBe("not-settled");
  expect(pickup?.unknown.issueSize).toBe("not-recorded");
  expect(pickup?.unknown.issueType).toBe("not-recorded");

  settle(db, 41);
  const after = read();
  expect(after.runs[0]).toMatchObject({
    merge: { repo: "example/app", number: 41, mergeSha: "a".repeat(40) },
    repairRounds: 2,
  });
  expect(after.runs[0]?.unknown.merge).toBeUndefined();
  // The pull request's own runs are the repairs, counted once on the pickup.
  expect(after.runs.map(({ workId, attempt }) => [workId, attempt])).toEqual([
    [ISSUE, 1],
    [PULL, 1],
    [PULL, 2],
  ]);
  expect(
    after.runs.filter(({ repairRounds }) => repairRounds !== null),
  ).toHaveLength(1);
  // A measured zero stays a zero; a run without a report has no streams.
  expect(after.runs[1]?.streams).toEqual([
    {
      provider: "anthropic",
      model: MODEL,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: null,
    },
  ]);
  expect(after.runs[2]?.streams).toBeNull();
  expect(after.runs[2]?.unknown.streams).toBe("not-reported");
  // Reading again reconciles to the same record.
  expect(read()).toEqual(after);
  expect(JSON.stringify(after)).not.toMatch(/private-host/);
});

test("a repeated report keeps only its newest revision and is not counted twice", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  delivered(db);
  report(db, ISSUE, 1, [{ model: MODEL, input: 100, output: 20 }], 2);
  const [pickup] = readOf(db)().runs;
  expect(pickup?.streams).toHaveLength(1);
  expect(pickup?.streams?.[0]).toMatchObject({ inputTokens: 100 });
});

test("a run that the Hub ended as published counts as no failure", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  launch(db, ISSUE, 1, "pickup", { terminal: "published" });
  const [run] = readOf(db)().runs;
  expect(run).toBeDefined();
  expect(run?.failure).toBeNull();
});

test("legacy runs, an account refusal and a mixed-model run keep their gaps visible", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  launch(db, ISSUE, 1, "pickup", { route: null });
  launch(db, ISSUE, 2, "pickup", {
    terminal: "released:runner-budget-exhausted",
  });
  launch(db, ISSUE, 3, "pickup");
  report(db, ISSUE, 3, [
    { model: MODEL, input: 10, output: 1, cacheRead: null },
    { model: "claude-haiku-5-5", input: 5, output: 1 },
  ]);
  openPull(db, ISSUE, 3, 41);
  settle(db, 41, "closed");
  const [legacy, refused, mixed] = readOf(db)().runs;
  expect(legacy?.applied).toMatchObject({
    runner: null,
    tier: null,
    supplier: null,
    model: MODEL,
  });
  expect(legacy?.unknown).toMatchObject({ route: "not-recorded" });
  expect(legacy?.failure).toBeNull();
  expect(refused?.failure).toBe("account");
  expect(mixed).toMatchObject({
    observed: { models: ["claude-haiku-5-5", MODEL], evidence: "mixed" },
    firstAttemptPublished: false,
    merge: null,
    repairRounds: 0,
  });
  expect(mixed?.unknown.merge).toBe("closed");
  // Both streams are kept apart, and an unstated cache read is no zero.
  expect(mixed?.streams?.map(({ model }) => model)).toEqual([
    MODEL,
    "claude-haiku-5-5",
  ]);
  expect(mixed?.streams?.[0]?.cacheReadTokens).toBeNull();
});

test("costs keep confirmed charges, unknown prices and shared charges apart", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  delivered(db);
  settle(db, 41);
  charge(db, "c-pickup", ISSUE, 1_500_000);
  charge(db, "c-shared", PULL, 700_000);
  charge(db, "c-euro", PULL, 300_000, "EUR");
  const record = readOf(db)();
  const [pickup, repairOne, repairTwo] = record.runs;
  // The issue's only run carries its confirmed charge.
  expect(pickup?.cost.confirmed).toEqual([
    { amountMicros: 1_500_000, currency: "USD" },
  ]);
  // No price source: an estimate is never made up.
  expect(pickup?.cost.estimate).toBeNull();
  expect(pickup?.unknown.estimate).toBe("no-price-source");
  // The pull request's two runs share its charges: neither gets them.
  for (const run of [repairOne, repairTwo]) {
    expect(run?.cost.confirmed).toBeNull();
    expect(run?.unknown.confirmed).toBe("unapportioned");
  }
  expect(record.unassignedCharges).toEqual([
    { workId: PULL, amountMicros: 300_000, currency: "EUR" },
    { workId: PULL, amountMicros: 700_000, currency: "USD" },
  ]);
  // A run of work that has no confirmed charge has none, rather than zero.
  using bare = new Database(":memory:");
  migrateHub(bare);
  delivered(bare);
  const [lone] = readOf(bare)().runs;
  expect(lone?.cost.confirmed).toBeNull();
  expect(lone?.unknown.confirmed).toBe("not-confirmed");
});

test("a run that never started is no run, and other issues stay out of scope", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  launch(db, ISSUE, 1, "pickup", { started: false });
  launch(db, "issue:github.com:1001:11", 1, "pickup");
  expect(readOf(db)().runs).toEqual([]);
});

test("a run the reader does not see whole is withheld and counted", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  delivered(db);
  let calls = 0;
  const firstOnly = sees(() => {
    calls += 1;
    return calls === 1;
  });
  const record = readOf(db, firstOnly)();
  expect(record.runs.map(({ workId }) => workId)).toEqual([ISSUE]);
  expect(record.withheld).toBe(2);
});

const HIDDEN = "2002";
/** Sees every repository but the hidden one. */
const notHidden = sees(
  (boundary) => !boundary.some((repo) => repo.includes(HIDDEN)),
);

test("a report or a charge recorded for a hidden repository stays out", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  delivered(db);
  db.run("UPDATE observation SET boundary=? WHERE work_id=?", [
    JSON.stringify([`sample/${HIDDEN}`]),
    ISSUE,
  ]);
  charge(db, "c-hidden", ISSUE, 900_000);
  db.run("UPDATE charge SET boundary=?", [
    JSON.stringify([`sample/${HIDDEN}`]),
  ]);
  // A visible charge read after the hidden one does not uncover the work's.
  charge(db, "c-later", ISSUE, 100_000);
  const [pickup] = readOf(db, notHidden)().runs;
  expect(pickup?.streams).toBeNull();
  expect(pickup?.unknown.streams).toBe("withheld");
  expect(pickup?.observed).toEqual({ models: [], evidence: "withheld" });
  expect(pickup?.cost.confirmed).toBeNull();
  expect(pickup?.unknown.confirmed).toBe("withheld");
});

test("the facts of a pull request the reader cannot see stay off the issue's run", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  delivered(db);
  settle(db, 41);
  db.run(
    `INSERT INTO offer(p,offer_id,host_id,boot,work_id,grant_rev,evaluation,status,expires_ms,payload)
    VALUES('work','o-pull','h','boot',?,1,1,'done',1,?)`,
    [
      PULL,
      JSON.stringify({
        inputs: [
          {
            partition: `repo:["github.com","${HIDDEN}"]`,
            target: JSON.stringify(["pull", 41]),
          },
        ],
      }),
    ],
  );
  const record = readOf(db, notHidden)();
  expect(record.runs.map(({ workId }) => workId)).toEqual([ISSUE]);
  expect(record.withheld).toBe(2);
  expect(record.runs[0]).toMatchObject({
    pull: null,
    merge: null,
    repairRounds: null,
  });
  expect(record.runs[0]?.unknown).toMatchObject({
    pull: "withheld",
    merge: "withheld",
    repairRounds: "withheld",
  });
});

test("an opening by the second run is no first publication, and both runs share the charge", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  launch(db, ISSUE, 1, "pickup");
  launch(db, ISSUE, 2, "pickup");
  openPull(db, ISSUE, 2, 41);
  charge(db, "c-issue", ISSUE, 1_000);
  // The opening run is the issue's second, and both runs share its charge.
  const [, second] = readOf(db)().runs;
  expect(second?.firstAttemptPublished).toBe(false);
  expect(second?.cost.confirmed).toBeNull();
  expect(second?.unknown.confirmed).toBe("unapportioned");
});

test("a partial report says so, and every accepted report names its models", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  launch(db, ISSUE, 1, "pickup");
  report(db, ISSUE, 1, [{ model: MODEL, input: 1, output: 1 }]);
  db.run("UPDATE observation SET coverage='partial'");
  const proposal = JSON.stringify(["result", ISSUE, 1, "proposal"]);
  db.run(
    `INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,work_id,attempt_no,run_id,details)
    VALUES('work','host',?,1,'b',150,150,'complete',?,1,'run-p','{}')`,
    [proposal, ISSUE],
  );
  db.run(
    `INSERT INTO token_line(p,source,event_id,revision,ordinal,provider,model,started_ms,ended_ms,input_tokens,output_tokens)
    VALUES('work','host',?,1,0,'anthropic','claude-haiku-5-5',100,150,1,1)`,
    [proposal],
  );
  const [run] = readOf(db)().runs;
  expect(run?.streamsCoverage).toBe("partial");
  expect(run?.observed).toEqual({
    models: ["claude-haiku-5-5", MODEL],
    evidence: "mixed",
  });
  // A run without a pull request says why it has no first publication.
  expect(run?.unknown.firstAttemptPublished).toBe("no-pull");
});

const REPOSITORY = "1001";
const MOVED_FROM = "3003";

/** Mark a repository's measurements purged. The rows stay until upkeep. */
function purge(db: Database, repository: string, throughMs: number) {
  db.run("INSERT INTO applied_purge(object_id,through_rev) VALUES (?,?)", [
    purgeObject([repository]),
    throughMs,
  ]);
}

/** Bind a work order to the repository its runs act on now. */
function offered(db: Database, workId: string) {
  db.run(
    `INSERT INTO offer(p,offer_id,host_id,boot,work_id,grant_rev,evaluation,status,expires_ms,payload)
    VALUES('work',?,'h','boot',?,1,1,'done',1,?)`,
    [
      `o-${workId}`,
      workId,
      JSON.stringify({ inputs: [{ partition: PARTITION, target: workId }] }),
    ],
  );
}

test("a purged charge stays out while a later run of its work survives", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  delivered(db);
  offered(db, ISSUE);
  offered(db, PULL);
  charge(db, "c-pickup", ISSUE, 1_500_000);
  charge(db, "c-shared", PULL, 700_000);
  charge(db, "c-hidden", PULL, 900_000);
  db.run("UPDATE charge SET boundary=? WHERE charge_id='c-hidden'", [
    JSON.stringify([HIDDEN]),
  ]);
  // The visible ones occurred before the purge, and every run started after it.
  db.run("UPDATE charge SET occurred_ms=50 WHERE charge_id<>'c-hidden'");
  purge(db, REPOSITORY, 100);
  purge(db, HIDDEN, 150);
  const covered = readOf(db, notHidden)();
  expect(covered.runs).toHaveLength(3);
  for (const run of covered.runs) {
    expect(run.cost.confirmed).toBeNull();
    // A purged charge withholds nothing either: it leaves no trace.
    expect(run.unknown.confirmed).toBe("not-confirmed");
  }
  expect(covered.unassignedCharges).toEqual([]);
  // A charge from after the purge still counts, and alone.
  charge(db, "c-later", ISSUE, 200_000);
  charge(db, "c-later-shared", PULL, 300_000);
  const later = readOf(db, notHidden)();
  expect(later.runs[0]?.cost.confirmed).toEqual([
    { amountMicros: 200_000, currency: "USD" },
  ]);
  expect(later.unassignedCharges).toEqual([
    { workId: PULL, amountMicros: 300_000, currency: "USD" },
  ]);
  // Removing the purged rows afterwards changes nothing in the answer.
  db.run("DELETE FROM charge WHERE occurred_ms=50 OR charge_id='c-hidden'");
  expect(readOf(db, notHidden)()).toEqual(later);
});

test("a report purged with its earlier repository stays out of a surviving run", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  delivered(db);
  offered(db, ISSUE);
  offered(db, PULL);
  db.run("UPDATE observation SET boundary=? WHERE work_id=?", [
    JSON.stringify([MOVED_FROM]),
    ISSUE,
  ]);
  purge(db, MOVED_FROM, 200);
  const [pickup, repair] = readOf(db)().runs;
  expect(pickup?.workId).toBe(ISSUE);
  expect(pickup?.streams).toBeNull();
  expect(pickup?.streamsCoverage).toBeNull();
  expect(pickup?.unknown.streams).toBe("purged");
  expect(pickup?.observed).toEqual({ models: [], evidence: "none" });
  // The other repository's report is untouched.
  expect(repair?.streams).toHaveLength(1);
  expect(repair?.observed.models).toEqual([MODEL]);
});

/** The sight of a real grant on the issue's repository, as a caller gets it. */
function granted(db: Database): Sight {
  for (const partition of ["directory", "work"])
    db.run(
      `INSERT INTO access_revision(p,subject,grant_rev,incarnation,expires_ms,scope_digest,scope_body,enabled)
      VALUES(?,'viewer:one',1,'grant',9999999,'scope',?,1)`,
      [
        partition,
        JSON.stringify({
          scope: ["capability:work.read", "repository:example/app"],
        }),
      ],
    );
  const sight = sightOf(
    drizzle(db),
    {
      subject: "viewer:one",
      grantRevision: 1,
      repositories: [
        {
          repositoryId: REPOSITORY,
          repoId: "example/app",
          workPartition: PARTITION,
        },
      ],
    },
    600_000,
  );
  if (!("of" in sight)) throw new Error("the grant was refused");
  return sight;
}

test("a pull request merged without a repair keeps its link and merge", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  launch(db, ISSUE, 1, "pickup");
  offered(db, ISSUE);
  // No run ever worked on the pull request, so nothing was offered on it.
  openPull(db, ISSUE, 1, 41);
  settle(db, 41);
  const [pickup] = readOf(db, granted(db))().runs;
  expect(pickup).toMatchObject({
    pull: { repo: "example/app", number: 41 },
    firstAttemptPublished: true,
    merge: { mergeSha: "a".repeat(40) },
    repairRounds: 0,
  });
});

test("a run that survives a purge takes nothing over from the purged one", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  launch(db, ISSUE, 1, "pickup");
  launch(db, ISSUE, 2, "pickup");
  offered(db, ISSUE);
  openPull(db, ISSUE, 2, 41);
  charge(db, "c-issue", ISSUE, 1_000);
  // Covers the first run, but neither the second nor the charge.
  purge(db, REPOSITORY, 101);
  const read = readOf(db, granted(db));
  const record = read();
  expect(record.runs.map(({ attempt }) => attempt)).toEqual([2]);
  expect(record.runs[0]).toMatchObject({
    firstAttemptPublished: null,
    cost: { confirmed: null },
    unknown: { firstAttemptPublished: "purged", confirmed: "unapportioned" },
  });
  expect(record.unassignedCharges).toEqual([
    { workId: ISSUE, amountMicros: 1_000, currency: "USD" },
  ]);
  // Once every run is purged, the work's later charge is gone with them.
  db.run("UPDATE applied_purge SET through_rev=102");
  expect(read()).toMatchObject({
    runs: [],
    withheld: 0,
    unassignedCharges: [],
  });
});

test("a run from before the evidence the Hub keeps says so, and is no zero", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  launch(db, ISSUE, 1, "pickup");
  const yearLater = 365 * 86_400_000;
  const [run] = readRunRecords(drizzle(db), everything, ISSUE, yearLater).runs;
  expect(run?.streams).toBeNull();
  expect(run?.unknown.streams).toBe("beyond-kept");
});

test("every finished terminal reports no failure while failed runs stay unclassified", () => {
  using db = new Database(":memory:");
  migrateHub(db);
  launch(db, ISSUE, 1, "pickup", { terminal: "completed" });
  launch(db, ISSUE, 2, "pickup", { terminal: "published" });
  launch(db, ISSUE, 3, "pickup", { terminal: "released:completed" });
  launch(db, ISSUE, 4, "pickup", { terminal: "failed" });
  launch(db, ISSUE, 5, "pickup", { terminal: "released:host-shutdown" });
  const failures = readRunRecords(
    drizzle(db),
    everything,
    ISSUE,
    600_000,
  ).runs.map(({ attempt, failure }) => ({ attempt, failure }));
  expect(failures).toEqual([
    { attempt: 1, failure: null },
    { attempt: 2, failure: null },
    { attempt: 3, failure: null },
    { attempt: 4, failure: "unclassified" },
    { attempt: 5, failure: "interrupted" },
  ]);
});
