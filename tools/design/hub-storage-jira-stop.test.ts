// Scope: evidence of another server at work in a Jira project. A dispatcher
// that holds an issue's lease can stop that issue's project with it, and no
// other. Only the operator's word starts the project again, after which the same
// evidence is no news.
import { strict as assert } from "node:assert";
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  effectDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import {
  type JiraEvidence,
  MAX_SETTLED,
} from "../../packages/protocol/src/jira-claim.ts";
import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  accepted,
  branch,
  grant,
  observation,
  trusted,
  unchanged,
} from "./hub-storage-fixture.ts";
import {
  offerToRunner,
  open,
  recoveryFixture,
  reservationId,
  runner,
  chainLink,
  journal,
  target,
} from "./hub-storage-recovery-fixture.ts";

// Each restart flushes to disk, which a busy machine does slowly.
setDefaultTimeout(30_000);

const CLOUD = "0a1b2c3d-1111-4222-8333-444455556666";
const SITE = `jira.${CLOUD}`;
const START = 1_000_000_000;
const MINUTE = 60_000;
/** Far beyond every clock here. */
const LATER = START * 1_000;
const ELSEWHERE = { ...runner, hostId: "2".repeat(32) };
const UNEXPLAINED = "unexplained-change" as const;
const NOT_FOUND = { ok: false, code: "not-found" } as const;
const SOURCE = { trackerInstanceId: SITE, targetRepository: "sample/widgets" };

const project = (trackerNamespace: string, trackerInstanceId = SITE) => ({
  kind: "tracker" as const,
  trackerInstanceId,
  trackerNamespace,
});
const idOf = (trackerNamespace: string, site = SITE) =>
  JSON.stringify([site, trackerNamespace]);

const marker = (id: string, atMs: number): JiraEvidence => ({
  reason: "foreign-marker",
  id,
  atMs,
});

/** A Hub with the projects 10001 and 10002 of one site, and what a test does
 * to it. `projects` are those that its configuration has. */
async function site(
  f: ReturnType<typeof recoveryFixture>,
  projects: readonly string[] | null = ["10001", "10002"],
) {
  const clock = { nowMs: START };
  const now = () => clock.nowMs;
  let config = {
    ...f.config,
    ...(projects
      ? { jiraProjects: projects.map((name) => idOf(name)) }
      : undefined),
  };
  let hub: RecoveredHubStorage = await open({ ...f, config }, { now });
  await offerToRunner(hub, runner, LATER);
  // Another enrolled host, with a grant of its own.
  await hub.recordDirectoryGrant({
    ...grant,
    subject: ELSEWHERE.hostId,
    expiresAtMs: LATER,
  });
  await hub.applyDirectoryGrant({
    subject: ELSEWHERE.hostId,
    revision: grant.revision,
    destination: "work",
  });
  for (const name of ["10001", "10002"])
    expect(
      await hub.bindSource({
        subject: project(name),
        instanceId: "sample",
        actor: "operator",
        trackerBinding: SOURCE as never,
      }),
    ).toEqual(accepted);

  /** The offer of an issue, and its claim, as far as the Hub lets them. */
  async function start(name: string, itemId: string, at = SITE) {
    const partition = trackerPartition(at);
    expect(await hub.addPartition(partition)).toMatchObject({ ok: true });
    expect(
      await hub.recordSourceObservation({
        ...trusted,
        kind: "tracker",
        observation: {
          ...observation,
          sourceInstanceId: at,
          namespace: name,
          itemId,
          observedAtMs: now(),
        },
      }),
    ).toEqual(accepted);
    const position = hub.nextSourceInvalidation(partition);
    assert(position);
    expect(await hub.applySourceInvalidation(position)).toEqual(accepted);
    expect(await hub.confirmSourceInvalidation(position, now())).toEqual(
      accepted,
    );
    const workId = `issue:${at}:${name}:${itemId}`;
    const offered = await hub.recordWorkOffer({
      ...runner,
      workId,
      offerId: `offer-${itemId}`,
      target: JSON.stringify([partition, JSON.stringify([name, itemId])]),
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 2,
      expiresAtMs: LATER,
      targets: [
        { ...branch, ref: `refs/heads/${itemId}` },
        {
          kind: "tracker-assignment",
          sourceInstanceId: at,
          workspaceId: name,
          itemId,
        },
      ],
      inputs: [position],
    });
    return { workId, offered };
  }
  const claim = (workId: string, leaseId = `lease-${workId.split(":")[3]}`) =>
    hub.claimWork({
      ...runner,
      workId,
      offerId: `offer-${workId.split(":")[3]}`,
      leaseId,
      id: leaseId,
      idempotencyKey: leaseId,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      authorityGeneration: 1,
      expiresAtMs: LATER,
    });
  /** An issue whose lease the runner holds. */
  async function held(name: string, itemId: string, at = SITE) {
    const { workId, offered } = await start(name, itemId, at);
    expect(offered).toMatchObject({ ok: true });
    expect(await claim(workId)).toMatchObject({
      ok: true,
      value: { attempt: 1 },
    });
    return {
      ...runner,
      authorityGeneration: 1,
      workId,
      attempt: 1,
      leaseId: `lease-${itemId}`,
    };
  }
  const stored = (name: string) =>
    hub.storedSource(project(name), hub.fence.recoveryEpoch);
  return {
    clock,
    start,
    claim,
    held,
    stored,
    get hub() {
      return hub;
    },
    report: (
      lease: Awaited<ReturnType<typeof held>>,
      evidence: JiraEvidence,
      more: object = {},
    ) => hub.noteJiraEvidence({ ...lease, ...more, evidence }),
    confirm: () => hub.confirmSourceOwner(project("10001"), "operator"),
    /** From the next opening on the configuration has these projects. */
    configure(names: readonly string[]) {
      config = { ...config, jiraProjects: names.map((name) => idOf(name)) };
    },
    /** Whether the Hub admits the launch of this lease's attempt. */
    async launch(lease: Awaited<ReturnType<typeof held>>) {
      const { workId, attempt } = lease;
      const launch = { effectKind: "launch", workId, attempt, target } as const;
      expect(
        await hub.reserveEffect({
          ...lease,
          ...launch,
          expectedEvidenceRevision: 1,
          id: "reserve",
          idempotencyKey: "reserve",
          reservationId,
          effectDigest: effectDigest(launch),
          evidenceDeadlineAtMs: LATER,
        }),
      ).toMatchObject({ ok: true });
      const link = chainLink(1, journalGenesis(journal), "consume-pending");
      const { invocationId } = link;
      const consume = {
        ...lease,
        id: "consume",
        idempotencyKey: "consume",
        expectedEvidenceRevision: 1,
        reservationId,
        invocationId,
        journalTipSeq: link.seq,
        journalTipDigest: link.entryDigest,
        anchorExtension: [link],
      };
      return () => hub.consumeEffect(consume);
    },
    /** Whether the Hub starts nothing new in the project. */
    isStopped: (name: string) =>
      hub.jiraProjectStopped(
        `issue:${SITE}:${name}:1`,
        hub.fence.recoveryEpoch,
      ),
    async reopen(reason: "reconcile" | "restore" = "reconcile") {
      hub[Symbol.dispose]();
      const fence = await f.anchor.readCoordinator("sample");
      assert(fence.ok);
      hub = await open(
        { ...f, config },
        { now, reason, expectedFence: fence.value },
      );
    },
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}

/** What the store holds of the site itself. */
const ownerRows = (f: ReturnType<typeof recoveryFixture>) =>
  f.db
    .query(
      "SELECT revision,body FROM event_record WHERE family='source-owner' ORDER BY revision",
    )
    .values()
    .map(([, body]) => JSON.parse(String(body)) as Record<string, unknown>);

for (const reason of ["foreign-marker", "unexplained-change"] as const)
  test(`${reason} stops one project, and work under way goes on`, async () => {
    using f = recoveryFixture();
    using on = await site(f);
    const lease = await on.held("10001", "501");
    const waiting = await on.start("10001", "502");
    const other = await on.start("10002", "601");
    expect(waiting.offered).toMatchObject({ ok: true });
    const evidence = { reason, id: "77001", atMs: START + 1 };
    expect(await on.report(lease, evidence)).toEqual(accepted);

    expect(on.isStopped("10001")).toBe(true);
    expect(on.stored("10001")).toMatchObject({
      otherHub: reason,
      evidence: [{ ...evidence, itemId: "501" }],
    });
    // What was offered before cannot be claimed any more.
    expect(await on.claim(waiting.workId)).toMatchObject({ ok: false });
    // The other project of the site goes on.
    expect(on.isStopped("10002")).toBe(false);
    expect(on.stored("10002")).not.toHaveProperty("otherHub");
    expect(await on.claim(other.workId)).toMatchObject({ ok: true });
    expect((await on.start("10002", "602")).offered).toMatchObject({
      ok: true,
    });

    // The lease that is out is renewed, and may still make its writes.
    on.clock.nowMs += MINUTE;
    const { workId, attempt, leaseId } = lease;
    expect(
      await on.hub.renewLeases({
        ...runner,
        authorityGeneration: 1,
        nowMs: on.clock.nowMs,
        leases: [{ workId, attempt, leaseId }],
      }),
    ).toMatchObject({ ok: true, value: [{ leaseId, status: "renewed" }] });
    // This reserves an effect, and expects the Hub to take it.
    await on.launch(lease);
  });

test("only the host of an issue's latest attempt can stop its project", async () => {
  using f = recoveryFixture();
  using on = await site(f, ["10001"]);
  const lease = await on.held("10001", "501");
  const unlisted = await on.held("10002", "601");
  const linear = await on.held("10001", "701", "linear");
  const evidence = marker("77001", START + 1);
  const before = ownerRows(f);
  for (const [from, more] of [
    [lease, { hostId: ELSEWHERE.hostId }],
    [lease, { leaseId: "lease-601" }],
    [lease, { leaseId: "no-lease" }],
    [lease, { attempt: 2 }],
    // The lease of one issue says nothing about another.
    [lease, { workId: unlisted.workId }],
    [lease, { workId: `issue:${SITE}:10001:502` }],
    [lease, { workId: `issue:jira.other:10001:501` }],
    [lease, { workId: `pull:${SITE}:10001:501` }],
    [lease, { workId: "work-order", leaseId: "lease" }],
    [unlisted, {}],
    [linear, {}],
  ] as const) {
    const outcome = await on.report(from, evidence, more);
    expect([more, outcome.ok]).toEqual([more, false]);
    expect(on.hub.jiraClaimFacts({ ...from, ...more }, []).ok).toBe(false);
  }
  expect(await on.report(lease, evidence, { boot: "another" })).toMatchObject({
    ok: false,
    code: "grant-stale",
  });
  expect(ownerRows(f)).toEqual(before);
  expect(on.isStopped("10001")).toBe(false);
  expect(on.isStopped("10002")).toBe(false);

  // The attempt is over, and nobody has the issue since.
  f.db.run("UPDATE attempt SET terminal='failed' WHERE work_id=?", [
    lease.workId,
  ]);
  expect(await on.report(lease, evidence)).toEqual(accepted);
  expect(on.isStopped("10001")).toBe(true);
});

test("an older attempt says nothing any more", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  const [row] = f.db
    .query<Record<string, string | number | null>, [string]>(
      "SELECT * FROM attempt WHERE work_id=?",
    )
    .all(lease.workId);
  const next = { ...row, attempt_no: 2, lease_id: "lease-next" };
  f.db.run("UPDATE attempt SET terminal='failed' WHERE work_id=?", [
    lease.workId,
  ]);
  const names = Object.keys(next);
  f.db.run(
    `INSERT INTO attempt(${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
    Object.values(next),
  );
  const evidence = marker("77001", START + 1);
  expect(await on.report(lease, evidence)).toEqual(NOT_FOUND);
  expect(on.isStopped("10001")).toBe(false);
  const now = { attempt: 2, leaseId: "lease-next" };
  expect(await on.report(lease, evidence, now)).toEqual(accepted);
});

test("a Hub that reads no Jira refuses the report and keeps nothing", async () => {
  using f = recoveryFixture();
  using on = await site(f, null);
  using bare = await site(recoveryFixture(), []);
  for (const hub of [on, bare]) {
    const lease = await hub.held("10001", "501");
    expect(await hub.report(lease, marker("77001", START + 1))).toEqual(
      NOT_FOUND,
    );
    expect(hub.isStopped("10001")).toBe(false);
  }
});

test("a project whose binding ended or went into a registry is not stopped here", async () => {
  for (const isMoved of [true, false]) {
    using f = recoveryFixture();
    using on = await site(f);
    const lease = await on.held("10001", "501");
    f.db.run("UPDATE attempt SET terminal='failed'");
    f.db.run("DELETE FROM exclusive_target");
    f.db.run("UPDATE offer SET status='expired' WHERE status='pending'");
    const subject = project("10001");
    const change = { subject, instanceId: "sample", actor: "operator" };
    expect(
      await (isMoved
        ? on.hub.moveToRegistry(subject, "operator")
        : on.hub.removeSource(change)),
    ).toEqual(accepted);
    const before = ownerRows(f);
    expect(await on.report(lease, marker("77001", START + 1))).toEqual(
      NOT_FOUND,
    );
    expect(on.hub.jiraClaimFacts(lease, [])).toEqual(NOT_FOUND);
    expect(ownerRows(f)).toEqual(before);
    expect(on.stored("10001")?.inRegistry).toBe(isMoved ? true : undefined);
  }
});

test("after the operator's word the same evidence is no news, and later evidence is", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  on.clock.nowMs = START + 60 * MINUTE;
  const old = marker("77001", START + 30 * MINUTE);
  const recent = marker("77002", START + 58 * MINUTE);
  expect(await on.report(lease, old)).toEqual(accepted);
  // More of it is kept while the project is stopped, each once.
  expect(await on.report(lease, recent)).toEqual(accepted);
  expect(await on.report(lease, recent)).toEqual(unchanged);
  expect(on.stored("10001")?.evidence?.map(({ id }) => id)).toEqual([
    "77001",
    "77002",
  ]);

  expect(await on.confirm()).toEqual(accepted);
  expect(on.isStopped("10001")).toBe(false);
  expect(on.stored("10001")).not.toHaveProperty("evidence");
  const facts = () => on.hub.jiraClaimFacts(lease, []);
  expect(facts()).toEqual({
    ok: true,
    value: {
      // Five minutes before the word: the Hub's clock may run ahead of Jira's.
      confirmedAtMs: START + 55 * MINUTE,
      settled: [recent],
      knownLeaseIds: [],
    },
  });
  for (const known of [old, recent]) {
    expect(await on.report(lease, known)).toEqual(unchanged);
    expect(on.isStopped("10001")).toBe(false);
  }
  // A second word forgets neither.
  on.clock.nowMs += MINUTE;
  expect(await on.confirm()).toEqual(accepted);
  expect(await on.report(lease, recent)).toEqual(unchanged);

  // Nor does the next stop, or the word that ends it.
  const next = marker("77009", on.clock.nowMs);
  expect(await on.report(lease, next)).toEqual(accepted);
  expect(await on.report(lease, old)).toEqual(unchanged);
  expect(await on.report(lease, recent)).toEqual(unchanged);
  expect(on.stored("10001")?.evidence?.map(({ id }) => id)).toEqual(["77009"]);
  expect(await on.confirm()).toEqual(accepted);
  expect(await on.report(lease, recent)).toEqual(unchanged);
  expect(on.isStopped("10001")).toBe(false);

  // The same comment, edited since, is another matter.
  const edited = { ...recent, atMs: recent.atMs + 1 };
  expect(await on.report(lease, edited)).toEqual(accepted);
  expect(on.isStopped("10001")).toBe(true);
  // An entry of the history is another thing than a comment with its ID.
  expect(await on.confirm()).toEqual(accepted);
  // Of the comment only its latest time is remembered.
  const known = facts();
  assert(known.ok);
  expect(known.value.settled.filter(({ id }) => id === recent.id)).toEqual([
    edited,
  ]);
  expect(
    await on.report(lease, { ...edited, reason: "unexplained-change" }),
  ).toEqual(accepted);
});

test("a Hub clock that runs ahead makes no new marker look old", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  // By Jira's clock it is four minutes earlier than the Hub says.
  on.clock.nowMs = START + 100 * MINUTE;
  expect(await on.confirm()).toEqual(accepted);
  const jira = (ms: number) => START + 96 * MINUTE + ms;
  expect(await on.report(lease, marker("77001", jira(1)))).toEqual(accepted);
  expect(on.isStopped("10001")).toBe(true);
  // What is older than the margin allows is old.
  expect(await on.confirm()).toEqual(accepted);
  const edge = START + 95 * MINUTE;
  expect(await on.report(lease, marker("77002", edge - 1))).toEqual(unchanged);
  expect(await on.report(lease, marker("77003", edge))).toEqual(accepted);
});

test("one word confirms both stopped projects of a site", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const first = await on.held("10001", "501");
  const second = await on.held("10002", "601");
  expect(await on.report(first, marker("77001", START + 1))).toEqual(accepted);
  expect(await on.report(second, marker("77002", START + 2))).toEqual(accepted);
  on.clock.nowMs += MINUTE;
  expect([on.isStopped("10001"), on.isStopped("10002")]).toEqual([true, true]);
  for (const name of ["10001", "10002"])
    expect(on.stored(name)?.evidence).toHaveLength(1);
  expect(await on.confirm()).toEqual(accepted);
  expect([on.isStopped("10001"), on.isStopped("10002")]).toEqual([
    false,
    false,
  ]);
  expect(await on.report(second, marker("77002", START + 2))).toEqual(
    unchanged,
  );
  // Each project knows its own evidence only.
  expect(await on.report(first, marker("77002", START + 2))).toEqual(accepted);
  expect([on.isStopped("10001"), on.isStopped("10002")]).toEqual([true, false]);
});

test("a restart and a restore keep the stop, and no report is a confirmation", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  const evidence = marker("77001", START + 1);
  expect(await on.report(lease, evidence)).toEqual(accepted);
  await on.reopen();
  expect(on.isStopped("10001")).toBe(true);
  expect(on.isStopped("10002")).toBe(false);
  expect(on.stored("10001")).toMatchObject({
    confirmed: true,
    evidence: [{ id: "77001", itemId: "501" }],
  });

  await on.reopen("restore");
  for (const name of ["10001", "10002"]) {
    expect(on.stored(name)).toMatchObject({ confirmed: false });
    expect(on.isStopped(name)).toBe(true);
  }
  expect(on.stored("10001")?.evidence).toHaveLength(1);
  // The whole site waits for the operator, who reads new evidence as well. The
  // restore began a new generation, which the host joins.
  const joined = { authorityGeneration: 2 };
  const later = marker("77002", START + 2);
  expect(await on.report(lease, evidence, joined)).toEqual(unchanged);
  expect(await on.report(lease, later, joined)).toEqual(accepted);
  for (const name of ["10001", "10002"])
    expect(on.stored(name)).toMatchObject({ confirmed: false });
  expect(on.stored("10001")?.evidence?.map(({ id }) => id)).toEqual([
    "77001",
    "77002",
  ]);

  expect(await on.confirm()).toEqual(accepted);
  expect([on.isStopped("10001"), on.isStopped("10002")]).toEqual([
    false,
    false,
  ]);
  await on.reopen();
  expect(on.isStopped("10001")).toBe(false);
});

test("the Hub names the leases it gave out, of those it is asked for", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  await on.held("10002", "601");
  const asked = ["lease-601", "lease-501", "lease-999", "lease'--"];
  expect(on.hub.jiraClaimFacts(lease, asked)).toMatchObject({
    ok: true,
    value: { knownLeaseIds: ["lease-501", "lease-601"] },
  });
  expect(on.hub.jiraClaimFacts(lease, ["lease-999"])).toMatchObject({
    ok: true,
    value: { knownLeaseIds: [] },
  });
  // Also of an attempt that is over.
  f.db.run("UPDATE attempt SET terminal='failed'");
  expect(on.hub.jiraClaimFacts(lease, asked)).toMatchObject({
    ok: true,
    value: { knownLeaseIds: ["lease-501", "lease-601"] },
  });
});

test("what is kept of one project is bounded", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  for (let n = 1; n <= 52; n += 1)
    expect(await on.report(lease, marker(`${9_000 + n}`, START + n))).toEqual(
      n <= 51 ? accepted : unchanged,
    );
  expect(on.stored("10001")?.evidence).toHaveLength(50);
  // An edited comment takes its own place, also in a full list.
  const edited = marker("9001", START + 60);
  expect(await on.report(lease, edited)).toEqual(accepted);
  expect(on.stored("10001")?.evidence).toHaveLength(50);
  expect(on.stored("10001")?.evidence?.[0]).toMatchObject(edited);
  on.clock.nowMs += MINUTE;
  expect(await on.confirm()).toEqual(accepted);
  expect(on.hub.jiraClaimFacts(lease, [])).toMatchObject({
    value: { settled: { length: 50 } },
  });
  expect(await on.report(lease, marker("9050", START + 50))).toEqual(unchanged);
  expect(await on.report(lease, edited)).toEqual(unchanged);
  expect(await on.report(lease, marker("9051", START + 51))).toEqual(accepted);

  // What two words settled within the margin is bounded too, or the answer
  // would break its own form.
  for (let n = 1; n <= 49; n += 1)
    expect(
      await on.report(lease, marker(`${8_000 + n}`, START + 100 + n)),
    ).toEqual(accepted);
  expect(await on.confirm()).toEqual(accepted);
  const facts = on.hub.jiraClaimFacts(lease, []);
  assert(facts.ok);
  expect(facts.value.settled).toHaveLength(MAX_SETTLED);
});

test("evidence is settled no later than the operator's word, whatever its time says", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  const ahead = [
    marker("90001", Number.MAX_SAFE_INTEGER),
    marker("90002", START + 30 * MINUTE),
    marker("90003", START + 1),
  ];
  for (const evidence of ahead)
    expect(await on.report(lease, evidence)).toEqual(accepted);
  // The Hub does not refuse it: its own clock may be the one that is wrong.
  expect(on.stored("10001")?.evidence).toMatchObject(ahead);
  expect(await on.confirm()).toEqual(accepted);
  expect(on.isStopped("10001")).toBe(false);
  expect(on.hub.jiraClaimFacts(lease, [])).toMatchObject({
    value: { settled: ahead.map((one) => ({ ...one, atMs: START })) },
  });
  // Another server writes these comments after all.
  for (const [at, { id }] of ahead.entries()) {
    expect(await on.report(lease, marker(id, START))).toEqual(unchanged);
    on.clock.nowMs = START + (at + 1) * MINUTE;
    expect(
      await on.report(lease, marker(id, START + (at ? 1 : 30 * MINUTE))),
    ).toEqual(accepted);
    expect(on.isStopped("10001")).toBe(true);
    on.clock.nowMs = START;
    expect(await on.confirm()).toEqual(accepted);
  }
});

test("the operator's word names all that it settles, of both projects", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const first = await on.held("10001", "501");
  const second = await on.held("10002", "601");
  expect(await on.report(first, marker("77001", START + 1))).toEqual(accepted);
  const change = { ...marker("77002", START + 2), reason: UNEXPLAINED };
  expect(await on.report(first, change)).toEqual(accepted);
  expect(on.stored("10001")?.otherHub).toBe("foreign-marker");
  const settled: unknown[] = [];
  const word = on.hub.confirmSourceOwner(
    project("10001"),
    "operator",
    (evidenceOf) =>
      settled.push(evidenceOf(project("10001")), evidenceOf(project("10002"))),
  );
  expect(await word).toEqual(accepted);
  expect(settled).toMatchObject([
    { evidence: [{ id: "77001" }, change] },
    undefined,
  ]);

  // A report that comes in before the word is named by it as well.
  on.clock.nowMs += MINUTE;
  const late = on.report(second, marker("77003", on.clock.nowMs));
  settled.length = 0;
  const next = on.hub.confirmSourceOwner(
    project("10001"),
    "operator",
    (evidenceOf) => settled.push(evidenceOf(project("10002"))),
  );
  expect(await Promise.all([late, next])).toEqual([accepted, accepted]);
  expect(settled).toMatchObject([
    { evidence: [{ id: "77003", itemId: "601" }] },
  ]);
});

test("a stop of one project hides no older evidence about another", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const first = await on.held("10001", "501");
  const second = await on.held("10002", "601");
  on.clock.nowMs = START + 60 * MINUTE;
  expect(await on.report(first, marker("77001", on.clock.nowMs))).toEqual(
    accepted,
  );
  expect(await on.report(second, marker("77002", START + 10 * MINUTE))).toEqual(
    accepted,
  );
  expect(on.isStopped("10002")).toBe(true);
});

test("binding a second repository counts as the operator's word", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  on.clock.nowMs = START + 60 * MINUTE;
  expect(
    await on.hub.bindSource({
      subject: project("10001"),
      instanceId: "sample",
      actor: "operator",
      trackerBinding: {
        ...SOURCE,
        targetRepository: { forgeId: "github.com", ownerId: "9", repoId: "8" },
      } as never,
      addsRepository: true,
    }),
  ).toEqual(accepted);
  const before = marker("77001", START + 30 * MINUTE);
  expect(await on.report(lease, before)).toEqual(unchanged);
  expect(await on.report(lease, marker("77002", on.clock.nowMs))).toEqual(
    accepted,
  );
});

test("the rows of an owner that no dispatcher stopped are as they were", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const repository = {
    kind: "repository",
    forgeId: "github.com",
    ownerId: "9001",
    repoId: "1001",
  } as const;
  const change = {
    subject: repository,
    instanceId: "sample",
    actor: "operator",
  };
  expect(await on.hub.bindSource(change)).toEqual(accepted);
  const note = { subject: repository, instanceId: "hub-b" };
  expect(await on.hub.noteOtherHub({ ...note, openedAtMs: START + 1 })).toEqual(
    accepted,
  );
  expect(await on.hub.confirmSourceOwner(repository, "operator")).toEqual(
    accepted,
  );
  expect(await on.confirm()).toEqual(accepted);
  const kept = ["actor", "recoveryEpoch", "version", "owner", "otherHubs"];
  for (const row of ownerRows(f))
    expect(Object.keys(row).filter((key) => !kept.includes(key))).toEqual([]);
  expect(JSON.stringify(ownerRows(f))).not.toContain("evidence");
  expect(JSON.stringify(ownerRows(f))).not.toContain("settled");
});

test("the operator's word says nothing about a stopped project that is not configured", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const first = await on.held("10001", "501");
  const second = await on.held("10002", "601");
  on.clock.nowMs = START + 60 * MINUTE;
  const old = marker("77001", START + 10 * MINUTE);
  const missed = marker("77003", START + 20 * MINUTE);
  const hidden = marker("77002", START + 59 * MINUTE);
  expect(await on.report(first, old)).toEqual(accepted);
  expect(await on.report(second, hidden)).toEqual(accepted);
  on.configure(["10001"]);
  await on.reopen();
  const covered: unknown[] = [];
  const word = () =>
    on.hub.confirmSourceOwner(project("10001"), "operator", (evidenceOf) =>
      covered.push(evidenceOf(project("10001")), evidenceOf(project("10002"))),
    );
  expect(await word()).toEqual(accepted);
  expect(covered).toMatchObject([{ evidence: [old] }, undefined]);
  expect(ownerRows(f).at(-1)).not.toHaveProperty("settled");
  // Nor does a second word, or a restore and the word after it.
  on.clock.nowMs += 60 * MINUTE;
  expect(await word()).toEqual(accepted);
  await on.reopen("restore");
  expect(await on.confirm()).toEqual(accepted);
  expect([on.isStopped("10001"), on.isStopped("10002")]).toEqual([false, true]);
  const kept = { otherHub: "foreign-marker", evidence: [hidden] };
  expect(on.stored("10002")).toMatchObject(kept);
  // For the other project the word counts from its own time on.
  const joined = { authorityGeneration: 2 };
  expect(await on.report(first, missed, joined)).toEqual(unchanged);

  // Configured again, it is shown and needs a word. Nothing of it was settled.
  on.configure(["10001", "10002"]);
  await on.reopen();
  expect(on.isStopped("10002")).toBe(true);
  expect(on.stored("10002")).toMatchObject(kept);
  expect(on.hub.jiraClaimFacts({ ...second, ...joined }, [])).toMatchObject({
    value: { confirmedAtMs: START + 115 * MINUTE, settled: [] },
  });
  expect(await on.confirm()).toEqual(accepted);
  expect(on.isStopped("10002")).toBe(false);
  for (const known of [hidden, missed])
    expect(await on.report(second, known, joined)).toEqual(unchanged);
});

/** The nth piece of a list, all dated within a minute. */
const nth = (n: number) => marker(`${9_000 + n}`, START + n);

test("a piece beyond a full list is not kept, but the stop says that more came", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  const other = await on.held("10002", "601");
  for (let n = 1; n <= 50; n += 1)
    expect(await on.report(lease, nth(n))).toEqual(accepted);
  // Neither a known piece nor an edit of one is more than the list holds.
  expect(await on.report(lease, nth(50))).toEqual(unchanged);
  expect(await on.report(lease, marker("9001", START + 60))).toEqual(accepted);
  expect(on.stored("10001")).not.toHaveProperty("hasUnlisted");
  // Nor is one that is old.
  const old = marker("7001", START - 6 * MINUTE);
  expect(await on.report(lease, old)).toEqual(unchanged);
  expect(on.stored("10001")).not.toHaveProperty("hasUnlisted");

  expect(await on.report(lease, nth(51))).toEqual(accepted);
  const marked = () => {
    const stored = on.stored("10001");
    expect(stored).toMatchObject({ hasUnlisted: true });
    expect(stored?.evidence).toHaveLength(50);
    expect(stored?.evidence?.map(({ id }) => id)).not.toContain("9051");
  };
  marked();
  // It is said once, whoever tells more and however often.
  const rows = ownerRows(f).length;
  for (const n of [51, 52, 53, 51])
    expect(await on.report(lease, nth(n))).toEqual(unchanged);
  expect(ownerRows(f)).toHaveLength(rows);
  // An edit of a kept piece, a stop of the other project, a restart and a
  // restore leave the mark.
  expect(await on.report(lease, marker("9002", START + 61))).toEqual(accepted);
  expect(await on.report(other, marker("77001", START + 1))).toEqual(accepted);
  marked();
  expect(on.stored("10002")).not.toHaveProperty("hasUnlisted");
  await on.reopen();
  marked();
  await on.reopen("restore");
  marked();

  // The word is told of it in its own decision, and ends it.
  const covered: unknown[] = [];
  on.clock.nowMs += 60 * MINUTE;
  expect(
    await on.hub.confirmSourceOwner(
      project("10001"),
      "operator",
      (evidenceOf) =>
        covered.push(
          evidenceOf(project("10001")),
          evidenceOf(project("10002")),
        ),
    ),
  ).toEqual(accepted);
  expect(covered).toMatchObject([
    { evidence: { length: 50 }, hasUnlisted: true },
    { evidence: [{ id: "77001" }] },
  ]);
  expect(covered[1]).not.toHaveProperty("hasUnlisted");
  const joined = { authorityGeneration: 2 };
  expect(
    await on.report(lease, marker("8001", on.clock.nowMs), joined),
  ).toEqual(accepted);
  expect(on.stored("10001")).not.toHaveProperty("hasUnlisted");
  expect(on.stored("10001")?.evidence).toHaveLength(1);
});

test("a stopped project that is not configured keeps the mark over the operator's word", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  const other = await on.held("10002", "601");
  for (const from of [other, lease])
    for (let n = 1; n <= 51; n += 1)
      expect(await on.report(from, nth(n))).toEqual(accepted);
  on.configure(["10001"]);
  await on.reopen();
  on.clock.nowMs += 60 * MINUTE;
  expect(await on.confirm()).toEqual(accepted);
  const kept = { evidence: { length: 50 }, hasUnlisted: true };
  expect(on.stored("10002")).toMatchObject(kept);
  // The word ended the other one's mark, also for its next stop.
  const next = marker("77001", on.clock.nowMs);
  expect(await on.report(lease, next)).toEqual(accepted);
  expect(on.stored("10001")).toMatchObject({ evidence: [next] });
  expect(on.stored("10001")).not.toHaveProperty("hasUnlisted");
  on.configure(["10001", "10002"]);
  await on.reopen();
  expect(on.stored("10002")).toMatchObject(kept);
  expect(await on.confirm()).toEqual(accepted);
  expect(on.stored("10002")).not.toHaveProperty("hasUnlisted");
  expect(on.isStopped("10002")).toBe(false);
});

for (const [pieces, words] of [
  [50, 2],
  [51, 2],
  [100, 8],
  [400, 2],
] as const)
  test(`one word helps with ${pieces} pieces, and so does each of ${words} an hour apart`, async () => {
    using f = recoveryFixture();
    using on = await site(f);
    const lease = await on.held("10001", "501");
    /** How many of the pieces the Hub takes for news. */
    async function told() {
      let news = 0;
      for (let n = 1; n <= pieces; n += 1) {
        const answer = await on.report(lease, nth(n));
        assert(answer.ok);
        if (answer.changed) news += 1;
      }
      return news;
    }
    expect(await told()).toBe(Math.min(pieces, 51));
    for (let word = 1; word <= words; word += 1) {
      on.clock.nowMs += 60 * MINUTE;
      let isTold: boolean | undefined;
      const said = await on.hub.confirmSourceOwner(
        project("10001"),
        "operator",
        (evidenceOf) => {
          isTold = evidenceOf(project("10001"))?.hasUnlisted;
        },
      );
      // Only the first word covers what was not listed, and is told so.
      expect([said, isTold ?? false]).toEqual([
        accepted,
        word === 1 && pieces > 50,
      ]);
      expect([word, await told(), on.isStopped("10001")]).toEqual([
        word,
        0,
        false,
      ]);
      const facts = on.hub.jiraClaimFacts(lease, []);
      expect(facts).toMatchObject({
        value: { confirmedAtMs: on.clock.nowMs - 5 * MINUTE, settled: [] },
      });
      // What Jira dates later stops the project again, until the next word.
      const later = marker("9001", on.clock.nowMs);
      expect(await on.report(lease, later)).toEqual(accepted);
      expect(on.isStopped("10001")).toBe(true);
    }
  });

for (const [what, name, at, isStopped] of [
  ["a Jira issue of the stopped project", "10001", SITE, true],
  ["a Jira issue of another project", "10002", SITE, false],
  ["a Linear issue", "10001", "linear", false],
] as const)
  test(`after the stop the Hub ${isStopped ? "refuses" : "admits"} the launch of ${what}`, async () => {
    using f = recoveryFixture();
    using on = await site(f);
    const reporter = await on.held("10001", "501");
    const lease = await on.held(name, "701", at);
    const consume = await on.launch(lease);
    expect(await on.report(reporter, marker("77001", START + 1))).toEqual(
      accepted,
    );
    const refused = { ok: false, code: "stale-evidence" };
    expect(await consume()).toMatchObject(isStopped ? refused : { ok: true });
    if (!isStopped) return;
    // It is refused for the stop alone, or while the site waits for the word
    // that a restore asks for.
    expect(await on.confirm()).toEqual(accepted);
    const inEpoch = (by: number) =>
      f.db.run(
        `UPDATE event_record SET body=json_set(body,'$.recoveryEpoch',
          json_extract(body,'$.recoveryEpoch')+${by}) WHERE family='source-owner'`,
      );
    inEpoch(-1);
    expect(await consume()).toMatchObject(refused);
    inEpoch(1);
    expect(await consume()).toMatchObject({ ok: true });
  });

test("what was launched before the stop goes on", async () => {
  using f = recoveryFixture();
  using on = await site(f);
  const lease = await on.held("10001", "501");
  const consume = await on.launch(lease);
  expect(await consume()).toMatchObject({ ok: true });
  expect(await on.report(lease, marker("77001", START + 1))).toEqual(accepted);
  // The Hub knows the launch, and does not judge it again.
  expect(await consume()).toMatchObject({
    ok: false,
    code: "already-consumed",
  });
  const { workId, attempt, leaseId } = lease;
  expect(
    await on.hub.renewLeases({
      ...runner,
      authorityGeneration: 1,
      nowMs: on.clock.nowMs,
      leases: [{ workId, attempt, leaseId }],
    }),
  ).toMatchObject({ value: [{ status: "renewed" }] });
});
