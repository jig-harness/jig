// What was in force when an attempt was claimed. Everything it copies is
// overwritten where it stands, so the copy has to be the claim's own.
import { packageWords } from "../../packages/hub/src/storage/claim-facts.ts";
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import type { SaidPackages } from "../../packages/hub/src/storage/claim-facts.ts";
import type {
  ClaimRules,
  EpicTest,
} from "../../packages/hub/src/storage/claim-item.ts";
import type { HubRecoveryOptions } from "../../packages/hub/src/storage/index.ts";
import { branch, grant, host, onPostgres } from "./hub-storage-fixture.ts";
import {
  ALPHA,
  type Delivery,
  digest,
  helpersOf,
  NOON,
} from "./hub-measurement-fixture.ts";
import {
  enrolledFixture,
  FOREVER,
  issueOf,
  LISTING,
  rows,
  rulesOf,
} from "./hub-claim-facts-fixture.ts";
import { issueRead, readCommit } from "./hub-storage-read-fixture.ts";
import {
  type Fixture,
  open,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

const accepted = { ok: true, changed: true } as const;
const WORK: Delivery = {
  ...ALPHA,
  workId: "issue:tracker:team:12",
  issue: { ...ALPHA.issue, target: '["team","12"]' },
};
const NEXT_BOOT = "9".repeat(32);
const packages = (digit: string): SaidPackages => ({
  platform: "linux-x64",
  dispatcher: digest(digit),
  harness: digest("e"),
  plugins: { "claude-code": digest("f") },
});
const startedBy = (digit: string): Partial<HubRecoveryOptions> => ({
  start: { hubDigest: digest(digit), cleanStop: true },
});

/** The facts of one attempt, with the packages that they name of its host. */
function factsOf(f: Fixture, attempt = 1) {
  const facts = rows(f, "claim-facts").find(
    ({ entity, revision }) => entity === WORK.workId && revision === attempt,
  );
  const process = f.db
    .query<{ host_id: string }, [string, number]>(
      "SELECT host_id FROM attempt WHERE work_id=? AND attempt_no=?",
    )
    .get(WORK.workId, attempt);
  const { hostPackages, ...body } = (facts?.body ?? {}) as {
    hostPackages?: number;
  };
  const said = rows(f, "host-packages").find(
    ({ entity, revision }) =>
      entity === process?.host_id && revision === hostPackages,
  );
  return {
    facts: body,
    packages:
      said &&
      Object.entries(said.body).find(([name]) => name === "packages")?.[1],
  };
}

/** The rule of a repository that marks its epics by a label or a type. */
const byLabelOrType: EpicTest = (_repository, { labels, nativeType }) =>
  labels.includes("epic") ||
  nativeType === "Epic" ||
  (nativeType === undefined ? undefined : false);

async function world(
  f: Fixture,
  options: Partial<HubRecoveryOptions> = {},
  rules: ClaimRules = rulesOf(LISTING),
) {
  const clock = { ms: NOON };
  const hub = await open(f, { now: () => clock.ms, ...options });
  const { claimWork } = hub;
  // The listener hands the rule of the repositories to each claim.
  Object.assign(hub, {
    claimWork: (request: Parameters<typeof claimWork>[0], refusal?: string) =>
      claimWork(request, refusal, rules),
  });
  const helpers = helpersOf(hub, clock);
  return {
    ...helpers,
    /** Read the issue with its native type, which stands beside its facts. */
    async readTyped(
      facts: Parameters<typeof helpers.readIssue>[1],
      issueType: string | null,
      of: Delivery = WORK,
    ) {
      const read = readCommit(
        hub.captureSourceTarget(of.issue),
        [
          issueRead(
            { itemId: "12", observedAtMs: clock.ms, ...facts },
            "repository",
          ),
        ],
        { sourceUpdatedAtMs: clock.ms, issueType },
      );
      expect(await hub.recordTrustedRead(read)).toEqual(accepted);
      for (;;) {
        const position = hub.nextSourceInvalidation(of.issue.partition);
        if (!position) break;
        await hub.applySourceInvalidation(position);
        await hub.confirmSourceInvalidation(position, clock.ms);
      }
    },
    hello: (said: SaidPackages, boot = runner.boot, previous?: string) =>
      hub.advanceIncarnation(runner.hostId, boot, previous, said),
  };
}

async function admit({ hub }: Awaited<ReturnType<typeof world>>) {
  expect(
    await hub.recordDirectoryGrant({
      ...grant,
      subject: runner.hostId,
      expiresAtMs: FOREVER,
      destinations: ["work"],
    }),
  ).toEqual(accepted);
  expect(
    await hub.applyDirectoryGrant({
      subject: runner.hostId,
      revision: host.grantRevision,
      destination: "work",
    }),
  ).toEqual(accepted);
}

const ISSUE = {
  itemId: "12",
  priority: 2 as const,
  issueLabels: ["area:hub", "area/store", "size:m", "customer: Example"],
};

test("a claim copies the item, the host's packages and the Hub's", async () => {
  using f = enrolledFixture();
  const m = await world(f, startedBy("7"));
  using _hub = m.hub;
  await admit(m);
  expect(await m.hello(packages("1"))).toMatchObject(accepted);
  await m.readPull(WORK);
  await m.readTyped(ISSUE, "Bug");
  await m.startAttempt(WORK);
  const copied = {
    facts: {
      version: 1,
      hubDigest: digest("7"),
      type: "bug",
      size: "m",
      areas: ["hub", "store"],
      priority: 2,
    },
    packages: packages("1"),
  };
  expect(factsOf(f)).toEqual(copied);

  // Nothing that is overwritten afterwards reaches the copy.
  m.clock.ms += 1_000;
  await m.readTyped({ priority: 4, issueLabels: ["size:l"] }, "Feature");
  expect(await m.hello(packages("2"), NEXT_BOOT, runner.boot)).toMatchObject(
    accepted,
  );
  expect(factsOf(f)).toEqual(copied);
});

test("a hello adds what a process runs once, and an earlier process keeps its own", async () => {
  using f = enrolledFixture();
  const m = await world(f);
  using _hub = m.hub;
  await admit(m);
  expect(await m.hello({ dispatcher: digest("1") })).toMatchObject(accepted);
  expect(await m.hello({ dispatcher: digest("1") })).toMatchObject({
    ok: true,
    changed: false,
  });
  expect(await m.hello(packages("1"))).toMatchObject(accepted);
  expect(await m.hello(packages("2"), NEXT_BOOT, runner.boot)).toMatchObject(
    accepted,
  );
  expect(await m.hello(packages("2"), NEXT_BOOT)).toMatchObject({
    ok: true,
    changed: false,
  });
  const row = (revision: number, binding: string, said: SaidPackages) => ({
    entity: runner.hostId,
    revision,
    binding,
    body: { version: 1, packages: said },
  });
  expect(rows(f, "host-packages")).toEqual([
    row(1, runner.boot, { dispatcher: digest("1") }),
    row(2, runner.boot, packages("1")),
    row(3, NEXT_BOOT, packages("2")),
  ]);
});

test("each attempt names the Hub that granted it, also after a restart", async () => {
  using f = enrolledFixture();
  let expectedFence: HubRecoveryOptions["expectedFence"];
  {
    const m = await world(f, startedBy("7"));
    using _hub = m.hub;
    await admit(m);
    await m.hello(packages("1"));
    await m.readPull(WORK);
    await m.readIssue(WORK, ISSUE);
    await m.startAttempt(WORK);
    await m.report(WORK, { outcome: "failed" });
    expectedFence = m.hub.fence;
  }
  const m = await world(f, { ...startedBy("8"), expectedFence });
  using _hub = m.hub;
  m.clock.ms += 1_000;
  await m.readIssue(WORK, { itemId: "12", issueLabels: [] });
  await m.startAttempt({ ...WORK, leaseId: "c".repeat(32) }, 2);
  expect(factsOf(f)).toMatchObject({
    facts: { hubDigest: digest("7"), size: "m" },
    packages: packages("1"),
  });
  // The host said no hello to the new Hub, which knows its packages all the same.
  expect(factsOf(f, 2)).toEqual({
    facts: {
      version: 1,
      hubDigest: digest("8"),
      size: null,
      areas: [],
      priority: 2,
    },
    packages: packages("1"),
  });
});

test("a later word of the same process changes nothing for an earlier attempt", async () => {
  using f = enrolledFixture();
  const m = await world(f);
  using _hub = m.hub;
  await admit(m);
  await m.hello(packages("1"));
  await m.readPull(WORK);
  await m.readIssue(WORK, { itemId: "12" });
  await m.startAttempt(WORK);
  await m.hello(packages("2"));
  expect(factsOf(f).packages).toEqual(packages("1"));
  await m.hello({ dispatcher: digest("3") });
  expect(factsOf(f).packages).toEqual(packages("1"));

  await m.report(WORK, { outcome: "failed" });
  await m.startAttempt({ ...WORK, leaseId: "c".repeat(32) }, 2);
  await m.hello(packages("4"));
  expect(factsOf(f).packages).toEqual(packages("1"));
  expect(factsOf(f, 2).packages).toEqual({ dispatcher: digest("3") });
});

test("a priority that was read as none wins over a label", async () => {
  using f = recoveryFixture();
  const m = await world(f);
  using _hub = m.hub;
  await admit(m);
  await m.readPull(WORK);
  await m.readIssue(WORK, {
    itemId: "12",
    priority: null,
    issueLabels: ["priority:p1"],
  });
  await m.startAttempt(WORK);
  expect(factsOf(f).facts).toEqual({
    version: 1,
    size: null,
    areas: [],
    priority: null,
  });
});

type Read = Parameters<Awaited<ReturnType<typeof world>>["readTyped"]>[0];

/** What a claim keeps of the parent. Each case is an issue of its own. */
const PARENTS: readonly {
  readonly name: string;
  readonly item: (parentId: string) => Read;
  readonly parent?: Read & { readonly type?: string | null };
  /** Damage to the rows of the issue and of its parent. */
  readonly damage?: (issue: string, parent: string) => readonly string[];
  readonly kept: (id: string) => object;
}[] = [
  { name: "nobody stated one", item: () => ({}), kept: () => ({}) },
  {
    name: "none was read",
    item: () => ({ parentIssueId: null }),
    kept: () => ({ parent: null }),
  },
  { name: "nobody read it", item: named, kept: (id) => ({ parent: { id } }) },
  {
    name: "an epic by its label",
    item: named,
    parent: { issueLabels: ["epic"] },
    kept: (id) => ({ parent: { id, epic: true } }),
  },
  {
    name: "an ordinary issue",
    item: named,
    parent: { issueLabels: ["size:l"], type: null },
    kept: (id) => ({ parent: { id, epic: false } }),
  },
  {
    name: "it has no label",
    item: named,
    parent: { issueLabels: [], type: null },
    kept: (id) => ({ parent: { id, epic: false } }),
  },
  {
    name: "no read said anything of its type",
    item: named,
    parent: { issueLabels: [] },
    kept: (id) => ({ parent: { id } }),
  },
  {
    name: "its key has no form as work",
    item: (issueId) => ({
      parentIssueRef: {
        trackerInstanceId: "tracker",
        namespace: "far/away",
        issueId,
        issueKey: "FAR-1",
      },
    }),
    kept: () => ({}),
  },
  {
    name: "nobody stated its labels",
    item: named,
    parent: {},
    kept: (id) => ({ parent: { id } }),
  },
  {
    name: "it is of another namespace, and its key is not kept",
    item: (issueId) => ({
      parentIssueRef: {
        trackerInstanceId: "tracker",
        namespace: "far",
        issueId,
        issueKey: "FAR-1",
      },
    }),
    kept: (id) => ({ parent: { id: id.replace(":team:", ":far:") } }),
  },
  {
    name: "an epic by its type",
    item: named,
    parent: { issueLabels: [], type: "Epic" },
    kept: (id) => ({ parent: { id, epic: true } }),
  },
  {
    name: "the read could not see its type",
    item: named,
    parent: { issueLabels: [], type: "Epic" },
    damage: (_issue, parent) => [
      `UPDATE item_facet SET facet='issue-type-unread',value_text='unread' WHERE facet='issue-type' AND item='${parent}'`,
    ],
    kept: (id) => ({ parent: { id } }),
  },
  {
    name: "its own row is damaged, and its type is not",
    item: named,
    parent: { issueLabels: [], type: "Epic" },
    damage: (_issue, parent) => [
      `UPDATE source_item SET presence='{',family_revision='[' WHERE item='${parent}'`,
    ],
    kept: (id) => ({ parent: { id, epic: true } }),
  },
  {
    name: "the reference is damaged",
    item: named,
    damage: (issue) => [
      `INSERT INTO item_facet(p,item,facet,value_text) VALUES ('tracker:tracker','${issue}','issue-parent','1:{')`,
      `UPDATE source_item SET family_revision='{"parentIssueId":{"revision":1}}' WHERE item='${issue}'`,
    ],
    kept: () => ({}),
  },
  {
    name: "no revision says which reference counts",
    item: named,
    damage: (issue) => [
      `INSERT INTO item_facet(p,item,facet,value_text) VALUES ('tracker:tracker','${issue}','issue-parent','1:{')`,
      `UPDATE source_item SET family_revision='[' WHERE item='${issue}'`,
    ],
    kept: () => ({}),
  },
];
function named(parentIssueId: string): Read {
  return { parentIssueId };
}

test("a claim keeps of the parent what is known of it, and no more", async () => {
  using f = recoveryFixture();
  const m = await world(f, {}, rulesOf(LISTING, byLabelOrType));
  using _hub = m.hub;
  await admit(m);
  await m.readPull(WORK);
  const cases = PARENTS.map((each, index) => ({
    ...each,
    index,
    issue: issueOf(WORK, String(20 + index), index.toString(16)),
    above: issueOf(WORK, String(60 + index), "0"),
  }));
  for (const { index, issue, above, item, parent, damage } of cases) {
    const itemId = String(60 + index);
    const { type, ...facts } = parent ?? {};
    if (type !== undefined)
      await m.readTyped({ itemId, ...facts }, type, above);
    else if (parent) await m.readIssue(above, { itemId, ...facts });
    await m.readIssue(issue, { itemId: String(20 + index), ...item(itemId) });
    for (const statement of damage?.(issue.issue.target, above.issue.target) ??
      [])
      f.db.run(statement);
    await m.startAttempt(issue, 1, [issue.issue]);
  }
  const keptOf = () => {
    const kept = new Map(
      rows(f, "claim-facts").map(({ entity, body }) => [entity, body]),
    );
    return cases.map(({ name, issue }) => [name, kept.get(issue.workId)]);
  };
  const expected = cases.map(({ name, above, kept }) => [
    name,
    { version: 1, ...kept(above.workId) },
  ]);
  expect(keptOf()).toEqual(expected);

  // What becomes of the parent afterwards is not what was in force.
  m.clock.ms += 1_000;
  for (const { index, issue, above, damage } of cases) {
    if (damage) continue;
    await m.readIssue(above, {
      itemId: String(60 + index),
      issueLabels: ["epic", "size:s"],
    });
    await m.readIssue(issue, {
      itemId: String(20 + index),
      parentIssueId: "98",
    });
  }
  expect(keptOf()).toEqual(expected);
});

test("labels that nobody read never prove that a parent is no epic", async () => {
  using f = recoveryFixture();
  const byLabel: EpicTest = (_repository, { labels }) =>
    labels.includes("epic");
  const m = await world(f, {}, rulesOf(LISTING, byLabel));
  using _hub = m.hub;
  await admit(m);
  await m.readPull(WORK);
  const parent = issueOf(WORK, "99", "9");
  await m.readIssue(parent, { itemId: "99" });
  await m.readIssue(WORK, { itemId: "12", parentIssueId: "99" });
  await m.startAttempt(WORK);
  expect(factsOf(f).facts).toEqual({
    version: 1,
    parent: { id: parent.workId },
  });
});

test("a parent of no known repository borrows no rule from the item's", async () => {
  using f = recoveryFixture();
  const asked: string[] = [];
  const m = await world(
    f,
    {},
    rulesOf(LISTING, (repository) => {
      asked.push(repository);
      return true;
    }),
  );
  using _hub = m.hub;
  await admit(m);
  await m.readPull(WORK);
  const parent = { ...issueOf(WORK, "99", "9"), repositoryId: "" };
  await m.readIssue(parent, { itemId: "99", issueLabels: ["epic"] });
  await m.readIssue(WORK, { itemId: "12", parentIssueId: "99" });
  await m.startAttempt(WORK);
  expect(factsOf(f).facts).toEqual({
    version: 1,
    parent: { id: parent.workId },
  });
  expect(asked).toEqual([]);
});

test("a rule that fails refuses no claim", async () => {
  using f = recoveryFixture();
  const fail = () => {
    throw new Error("no rule");
  };
  const m = await world(f, {}, { isEpic: fail, listedValues: fail });
  using _hub = m.hub;
  await admit(m);
  await m.readPull(WORK);
  const parent = issueOf(WORK, "99", "9");
  await m.readIssue(parent, { itemId: "99", issueLabels: ["epic"] });
  await m.readIssue(WORK, {
    itemId: "12",
    parentIssueId: "99",
    issueLabels: ["size:m"],
  });
  await m.startAttempt(WORK);
  expect(factsOf(f).facts).toEqual({
    version: 1,
    size: { listed: null },
    areas: [],
    parent: { id: parent.workId },
  });
});

test("facts that the database refuses cost no claim and no hello", async () => {
  using f = enrolledFixture();
  const m = await world(f);
  using _hub = m.hub;
  await admit(m);
  f.db.run(
    onPostgres
      ? "ALTER TABLE event_record ADD CONSTRAINT refused CHECK (family NOT IN ('claim-facts','host-packages'))"
      : `CREATE TRIGGER refused BEFORE INSERT ON event_record
          WHEN NEW.family IN ('claim-facts','host-packages') BEGIN SELECT RAISE(ABORT,'refused'); END`,
  );
  expect(await m.hello(packages("1"))).toMatchObject({ ok: true });
  await m.readPull(WORK);
  await m.readIssue(WORK, ISSUE);
  await m.startAttempt(WORK);
  expect(await m.hello(packages("2"), NEXT_BOOT, runner.boot)).toMatchObject(
    accepted,
  );
  expect(rows(f, "claim-facts")).toEqual([]);
  expect(rows(f, "host-packages")).toEqual([]);
});

test("a word of a process that the database refuses leaves its packages not known", async () => {
  using f = enrolledFixture();
  const m = await world(f);
  using _hub = m.hub;
  await admit(m);
  await m.hello(packages("1"));
  await m.readPull(WORK);
  await m.readIssue(WORK, { itemId: "12" });
  await m.startAttempt(WORK);
  const refused = `LIKE '%${digest("2")}%'`;
  f.db.run(
    onPostgres
      ? `ALTER TABLE event_record ADD CONSTRAINT refused CHECK (body NOT ${refused})`
      : `CREATE TRIGGER refused BEFORE INSERT ON event_record
          WHEN NEW.body ${refused} BEGIN SELECT RAISE(ABORT,'refused'); END`,
  );
  expect(await m.hello(packages("2"))).toMatchObject({ ok: true });
  await m.report(WORK, { outcome: "failed" });
  await m.startAttempt({ ...WORK, leaseId: "c".repeat(32) }, 2);
  expect(factsOf(f).packages).toEqual(packages("1"));
  expect(factsOf(f, 2)).toMatchObject({ facts: { version: 1 } });
  expect(factsOf(f, 2).packages).toBeUndefined();

  // The next word that can be kept counts again, also when it is the old one.
  await m.hello(packages("1"));
  await m.report(
    { ...WORK, leaseId: "c".repeat(32) },
    { attempt: 2, outcome: "failed" },
  );
  await m.startAttempt({ ...WORK, leaseId: "d".repeat(32) }, 3);
  expect(factsOf(f, 3).packages).toEqual(packages("1"));
});

/** Let the database refuse every write that would keep the packages of `digit`
 * or take older ones out of use. What this gives back ends it. */
function refusePackages(f: Fixture, digit: string) {
  const isRefused = (row: string) =>
    `(${row}family='host-packages' AND (${row}binding='' OR ${row}body LIKE '%${digest(digit)}%'))`;
  if (onPostgres) {
    f.db.run(
      `ALTER TABLE event_record ADD CONSTRAINT refused CHECK (NOT ${isRefused("")})`,
    );
    return () => f.db.run("ALTER TABLE event_record DROP CONSTRAINT refused");
  }
  const writes = ["INSERT", "UPDATE"];
  for (const write of writes)
    f.db.run(
      `CREATE TRIGGER refused_${write} BEFORE ${write} ON event_record
        WHEN ${isRefused("NEW.")} BEGIN SELECT RAISE(ABORT,'refused'); END`,
    );
  return () => {
    for (const write of writes) f.db.run(`DROP TRIGGER refused_${write}`);
  };
}

test("a claim names no packages while the newest word on them is a refused one", async () => {
  using f = enrolledFixture();
  const m = await world(f);
  using _hub = m.hub;
  const lease = (attempt: number) => ({
    ...WORK,
    leaseId: attempt.toString(16).repeat(32),
  });
  await admit(m);
  await m.hello(packages("1"));
  await m.readPull(WORK);
  await m.readIssue(WORK, { itemId: "12" });
  await m.startAttempt(lease(1));
  const accept = refusePackages(f, "2");
  expect(await m.hello(packages("2"))).toMatchObject({ ok: true });
  await m.report(lease(1), { outcome: "failed" });
  await m.startAttempt(lease(2), 2);
  expect(factsOf(f).packages).toEqual(packages("1"));
  expect(factsOf(f, 2)).toMatchObject({ facts: { version: 1 } });
  expect(factsOf(f, 2).packages).toBeUndefined();
  // A database that takes writes again doesn't make the older ones true.
  accept();
  await m.report(lease(2), { attempt: 2, outcome: "failed" });
  await m.startAttempt(lease(3), 3);
  expect(factsOf(f, 3).packages).toBeUndefined();
  // The host's next word does, also when it is the older one again.
  await m.report(lease(3), { attempt: 3, outcome: "failed" });
  await m.hello(packages("1"));
  await m.startAttempt(lease(4), 4);
  expect(factsOf(f, 4).packages).toEqual(packages("1"));
});

test("a word that is kept again ends what the Hub remembers of a refused one", async () => {
  using f = enrolledFixture();
  const m = await world(f);
  using _hub = m.hub;
  await admit(m);
  await m.hello(packages("1"));
  refusePackages(f, "2");
  await m.hello(packages("2"));
  await m.hello(packages("3"));
  await m.readPull(WORK);
  await m.readIssue(WORK, { itemId: "12" });
  await m.startAttempt(WORK);
  expect(factsOf(f).packages).toEqual(packages("3"));
});

test("a refused word that overlaps the kept one before it counts", async () => {
  using f = enrolledFixture();
  const m = await world(f);
  using _hub = m.hub;
  await admit(m);
  await m.hello(packages("1"));
  await m.readPull(WORK);
  await m.readIssue(WORK, { itemId: "12" });
  refusePackages(f, "2");
  await Promise.all([m.hello(packages("3")), m.hello(packages("2"))]);
  await m.startAttempt(WORK);
  expect(factsOf(f).packages).toBeUndefined();
});

test("a claim that waits behind a refused word names no packages", async () => {
  using f = enrolledFixture();
  const m = await world(f);
  using _hub = m.hub;
  await admit(m);
  await m.hello(packages("1"));
  await m.readPull(WORK);
  await m.readIssue(WORK, { itemId: "12" });
  const offerId = await m.offer(WORK, 1, [WORK.pull, WORK.issue]);
  refusePackages(f, "2");
  const claim = () =>
    m.hub.claimWork({
      ...runner,
      workId: WORK.workId,
      offerId,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 2,
      authorityGeneration: 1,
      id: "behind",
      idempotencyKey: "behind",
      leaseId: WORK.leaseId,
      expiresAtMs: FOREVER,
    });
  // The word is refused in its third decision. The claim comes while that one
  // holds the directory, so it is decided before the hello has ended.
  const { ms } = m.clock;
  let decisions = 0;
  let claimed: ReturnType<typeof claim> | undefined;
  Object.defineProperty(m.clock, "ms", {
    get() {
      decisions += 1;
      if (decisions === 3) claimed = claim();
      return ms;
    },
  });
  expect(await m.hello(packages("2"))).toMatchObject({ ok: true });
  expect(await claimed).toMatchObject({ ok: true, changed: true });
  expect(factsOf(f).packages).toBeUndefined();
});

test("the word that was decided last counts, whichever hello ends first", () => {
  const boots = [runner.boot, NEXT_BOOT] as const;
  for (const isLastRefused of [true, false]) {
    const words = packageWords(() => Promise.reject(new Error("unused")));
    const first = words.turn();
    const last = words.turn();
    words.heard("host", boots[0], last, isLastRefused);
    words.heard("host", boots[0], first, !isLastRefused);
    expect(words.isRefused("host", boots[0])).toBe(isLastRefused);
    // It says nothing of another process or of another host.
    expect(words.isRefused("host", boots[1])).toBe(false);
    expect(words.isRefused("other", boots[0])).toBe(false);
    // The next process of the host starts anew.
    words.heard("host", boots[1], words.turn(), false);
    expect(words.isRefused("host", boots[0])).toBe(false);
  }
});

test("a process that is not let in leaves standing what was refused to the active one", async () => {
  using f = enrolledFixture();
  const m = await world(f);
  using hub = m.hub;
  await admit(m);
  await m.hello(packages("1"));
  await m.readPull(WORK);
  await m.readIssue(WORK, { itemId: "12" });
  refusePackages(f, "2");
  await m.hello(packages("2"));
  expect(
    await hub.advanceIncarnation(
      runner.hostId,
      NEXT_BOOT,
      "f".repeat(32),
      packages("3"),
    ),
  ).toMatchObject({ ok: false });
  await m.startAttempt(WORK);
  expect(factsOf(f).packages).toBeUndefined();
});

test("a damaged number of a host's packages refuses no hello", async () => {
  using f = enrolledFixture();
  f.db.run(
    "INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body) VALUES ('directory','host-packages',?,-1,'x',1,'{}')",
    [runner.hostId],
  );
  const m = await world(f);
  using _hub = m.hub;
  expect(await m.hello(packages("1"))).toMatchObject(accepted);
  expect(rows(f, "host-packages").map(({ revision }) => revision)).toEqual([
    -1, 1,
  ]);
});

test("without the rule of its repository a parent is neither an epic nor none", async () => {
  using f = recoveryFixture();
  const m = await world(f);
  using _hub = m.hub;
  await admit(m);
  await m.readPull(WORK);
  const parent = issueOf(WORK, "99", "9");
  await m.readIssue(parent, { itemId: "99", issueLabels: ["epic"] });
  await m.readIssue(WORK, { itemId: "12", parentIssueId: "99" });
  await m.startAttempt(WORK);
  expect(factsOf(f).facts).toEqual({
    version: 1,
    parent: { id: parent.workId },
  });
});

test("a claim leaves out what nobody stated, and repeats nothing", async () => {
  using f = recoveryFixture();
  const m = await world(f);
  using hub = m.hub;
  await admit(m);
  await m.readPull(WORK);
  await m.readIssue(WORK, { itemId: "12" });
  await m.startAttempt(WORK);
  expect(factsOf(f)).toEqual({ facts: { version: 1 }, packages: undefined });
  const offerId = `${WORK.workId}-1`;
  expect(
    await hub.claimWork({
      ...runner,
      workId: WORK.workId,
      offerId,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 2,
      authorityGeneration: 1,
      id: `wire-${offerId}`,
      idempotencyKey: `claim-${offerId}`,
      leaseId: WORK.leaseId,
      expiresAtMs: FOREVER,
    }),
  ).toMatchObject({ ok: true, changed: false });
  expect(rows(f, "claim-facts")).toHaveLength(1);
});

test("a host's packages count for the process that named them alone", async () => {
  using f = enrolledFixture();
  const m = await world(f);
  using hub = m.hub;
  await admit(m);
  await m.hello(packages("1"));
  // A Hub that does not keep them let the next process in.
  const next = await hub.advanceIncarnation(
    runner.hostId,
    NEXT_BOOT,
    runner.boot,
  );
  assert(next.ok);
  const { grantRevision } = next.enrollment;
  expect(
    await hub.applyDirectoryGrant({
      subject: runner.hostId,
      revision: grantRevision,
      destination: "work",
    }),
  ).toEqual(accepted);
  await m.readPull(WORK);
  await m.readIssue(WORK, { itemId: "12", priority: null });
  const process = { ...runner, boot: NEXT_BOOT, grantRevision };
  const offerId = "offer";
  expect(
    await hub.recordWorkOffer({
      ...process,
      workId: WORK.workId,
      offerId,
      target: WORK.workId,
      evidenceRevision: 1,
      evaluation: 2,
      remaining: 5,
      expiresAtMs: FOREVER,
      targets: [branch],
      inputs: [WORK.issue].map((target) => ({
        ...target,
        watermark: hub.captureSourceTarget(target).watermark,
      })),
    }),
  ).toEqual(accepted);
  expect(
    await hub.claimWork({
      ...process,
      workId: WORK.workId,
      offerId,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 2,
      authorityGeneration: 1,
      id: "wire",
      idempotencyKey: "claim",
      leaseId: WORK.leaseId,
      expiresAtMs: FOREVER,
    }),
  ).toMatchObject(accepted);
  expect(factsOf(f)).toEqual({
    facts: { version: 1, priority: null },
    packages: undefined,
  });
});

test.each([
  ["a presence that is no JSON", "presence='{'"],
  ["an empty presence", "presence=''"],
  ["a presence of null", "presence='null'"],
])("%s refuses no claim", async (_name, damage) => {
  using f = recoveryFixture();
  const m = await world(f);
  using _hub = m.hub;
  await admit(m);
  await m.readPull(WORK);
  await m.readIssue(WORK, {
    itemId: "12",
    priority: null,
    issueLabels: ["size:m", "priority:p1"],
  });
  f.db.run(`UPDATE source_item SET ${damage} WHERE source_kind='issue'`);
  await m.startAttempt(WORK);
  // Whether the issue has a priority can't be read, so nothing says it.
  expect(factsOf(f).facts).toEqual({ version: 1, size: "m", areas: [] });
});

test.each(["{", '{"size":"l","version":1}'])(
  "a claim writes its own facts over the row %p that stands there already",
  async (body) => {
    using f = enrolledFixture();
    const m = await world(f, startedBy("7"));
    using _hub = m.hub;
    await admit(m);
    await m.readPull(WORK);
    await m.readIssue(WORK, ISSUE);
    f.db.run(
      "INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body) VALUES ('work','claim-facts',?,1,'[\"other\"]',1,?)",
      [WORK.workId, body],
    );
    m.clock.ms += 1_000;
    await m.startAttempt(WORK);
    expect(factsOf(f).facts).toEqual({
      version: 1,
      hubDigest: digest("7"),
      size: "m",
      areas: ["hub", "store"],
      priority: 2,
      replaced: true,
    });
    // It says when these facts were written and where the item was then.
    const { binding, occurred_ms } =
      f.db
        .query<{ binding: string; occurred_ms: bigint }, []>(
          "SELECT binding,occurred_ms FROM event_record WHERE family='claim-facts'",
        )
        .get() ?? {};
    expect([binding, Number(occurred_ms)]).toEqual([
      '["repository"]',
      m.clock.ms,
    ]);
  },
);

test("labels give the type and the priority that no field states, and few areas", async () => {
  using f = recoveryFixture();
  const m = await world(f);
  using _hub = m.hub;
  await admit(m);
  await m.readPull(WORK);
  const areas = Array.from({ length: 10 }, (_, n) => `a${n}`);
  await m.readIssue(WORK, {
    itemId: "12",
    issueLabels: ["type:bug", "priority:p1", ...areas.map((a) => `area:${a}`)],
  });
  await m.startAttempt(WORK);
  expect(factsOf(f).facts).toEqual({
    version: 1,
    type: "bug",
    size: null,
    priority: "p1",
    areas: [...areas.slice(0, 8), { listed: true }],
  });
});
