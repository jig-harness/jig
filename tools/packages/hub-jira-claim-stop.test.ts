// Scope: a dispatcher that finds another server at work in a Jira project tells
// its Hub over the signed connection. The Hub offers nothing new there, says
// which project, why and what to run, and goes on once the operator confirms.
import { strict as assert } from "node:assert";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { join } from "node:path";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { type Grant, hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { mayStartLater } from "../../packages/dispatcher/src/host/lease.ts";
import { jiraClaimHub } from "../../packages/dispatcher/src/publisher/jira-claim-hub.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import { JIRA_STOP_PATH } from "../../packages/protocol/src/jira-claim.ts";
import {
  createHubClient,
  type HostClock,
  type HubClient,
} from "../../packages/protocol/src/hub-client.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { SOURCE_INELIGIBLE_COOLDOWN_MS } from "../../packages/hub/src/storage/repo-hold-labels.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import {
  launch,
  launched,
  openLedger,
  PATCH,
  signerOf,
} from "./hub-effects-fixture.ts";
import {
  JIRA_INSTANCE,
  JIRA_PARTITION,
  openJiraHub,
  OTHER_PROJECT_ID,
  PROJECT_ID,
} from "./hub-jira-fixture.ts";
import {
  meetClocks,
  MINUTE,
  optionsOf,
  put,
  started,
  together,
  type World,
} from "./hub-jira-offers.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";
import { claim } from "./hub-offers-fixture.ts";
import { storeWork } from "./hub-work-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";

// A busy machine takes longer to answer over the loopback.
setDefaultTimeout(120_000);

const COMMAND = `main.js bind-source <configuration> confirm ${JIRA_INSTANCE}`;
const elsewhere = { key: "ELSE-3", projectId: OTHER_PROJECT_ID };

/** Two projects with an issue each, and the lease of the first one's. */
async function claimed(world: World) {
  put(world, 1);
  const running = await started(world, [1]);
  const pickups = createPickups(optionsOf(world));
  const evaluate = async () => {
    meetClocks(world);
    await pickups.evaluate(new AbortController().signal);
    return await world.feed.poll(null);
  };
  const served = await evaluate();
  meetClocks(world);
  const claiming = await claim(world, served, "1".repeat(32));
  assert(claiming.ok, JSON.stringify(claiming));
  const enrollment = world.host.state.read();
  assert(enrollment);
  const client = createHubClient(
    enrollment,
    { now: world.scratch.clock.now },
    enrollment.recoveryEpoch,
  );
  /** Whether the Hub said that the project is stopped, for each report. */
  const stops: boolean[] = [];
  const told: Pick<HubClient, "signed"> = {
    async signed(path, ...rest) {
      const answer = await client.signed(path, ...rest);
      const { payload } = answer as { payload: { stopped: boolean } };
      if (path === JIRA_STOP_PATH) stops.push(payload.stopped);
      return answer;
    },
  };
  const [event] = served.events;
  assert(event?.kind === "work.offered");
  return {
    running,
    evaluate,
    offered: async () =>
      (await evaluate()).events
        .flatMap(({ kind, payload }) =>
          kind === "work.offered"
            ? payload.workId.split(":").slice(2).join("/")
            : [],
        )
        .toSorted(),
    client,
    lease: event.payload,
    stops,
    hub: jiraClaimHub(told, () => signerOf(enrollment)),
    issue: {
      workId: event.payload.workId,
      attempt: 1,
      leaseId: "1".repeat(32),
    },
    now: () => world.scratch.clock.now(),
  };
}

const jiraRows = (rows: readonly { readonly source: string }[]) =>
  rows.filter(({ source }) => /^\d+$/.test(source));

test("a report over the wire stops one project until the operator confirms", async () => {
  await using world = await openJiraHub({ hasTwoProjects: true });
  const { bindings } = world.intake;
  const on = await claimed(world);
  const { stops } = on;
  await using _running = on.running;
  const cards = (seen = [String(REPO_ID)]) =>
    (world.intake.sourceHealth(seen).sourceReads ?? []).filter(({ name }) =>
      name.startsWith("stopped-project"),
    );
  const read = (project: string, number: number) =>
    world.pass(
      () =>
        !!world.hub.hub.sourceItem(
          JIRA_PARTITION,
          issueTarget(project, String(20_000 + number)),
        ),
      20 * MINUTE,
    );
  // Read before the stop, and not offered yet.
  put(world, 4);
  await read(PROJECT_ID, 4);
  expect(cards()).toEqual([]);
  const facts = await on.hub.facts(on.issue, [
    on.issue.leaseId,
    "2".repeat(32),
    "not a lease\n",
  ]);
  expect(facts).toMatchObject({
    settled: [],
    knownLeaseIds: [on.issue.leaseId],
    stopped: false,
  });

  const evidence = {
    reason: "foreign-marker",
    id: "77001",
    atMs: on.now() + 1,
  } as const;
  expect(await on.hub.tell(on.issue, evidence)).toBe("taken");
  expect(stops).toEqual([true]);
  expect(await on.hub.facts(on.issue, [])).toMatchObject({ stopped: true });
  const rows = jiraRows(await bindings.list());
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({
    state: "another-hub",
    project: "PROJ",
    evidence: [{ issue: "PROJ-1", reason: "foreign-marker", id: "77001" }],
  });
  expect(rows[0]).not.toHaveProperty("notListed");
  expect(rows[1]).toMatchObject({ state: "served" });
  const { hint } = rows[0] as unknown as { hint: string };
  for (const said of ["PROJ-1", "comment 77001", COMMAND])
    expect(hint).toContain(said);
  expect(hint).not.toContain("ELSE");
  await expect(bindings.bind(PROJECT_ID, "operator")).rejects.toMatchObject({
    message: expect.stringContaining(COMMAND),
  });

  // Health says it to whoever may see the project's repository.
  expect(cards()).toEqual([
    {
      source: "jira",
      name: "stopped-project PROJ",
      state: "refused",
      readAtMs: null,
      reason: expect.stringContaining(COMMAND),
    },
  ]);
  expect(cards()[0]?.reason?.length).toBeLessThanOrEqual(256);
  expect(cards(["another"])).toEqual([]);
  // A site that waits for the operator after a restore shows it as well.
  const inEpoch = (epoch: number) =>
    storeWork(world.hub, (db) => {
      db.run(
        "UPDATE event_record SET body=json_set(body,'$.recoveryEpoch',?) WHERE family='source-owner'",
        [epoch],
      );
    });
  const { recoveryEpoch } = world.hub.hub.fence;
  inEpoch(recoveryEpoch - 1);
  expect(cards()).toHaveLength(1);
  expect(jiraRows(await bindings.list())).toMatchObject([
    { state: "restore-unconfirmed", project: "PROJ", hint },
    { state: "restore-unconfirmed" },
  ]);
  inEpoch(recoveryEpoch);

  // Nothing new of this project is offered, and the other one goes on.
  put(world, 2);
  put(world, 3, {}, elsewhere);
  await read(OTHER_PROJECT_ID, 3);
  expect(await on.offered()).toEqual([`${OTHER_PROJECT_ID}/20003`]);

  // The operator reads every piece before the word, and what it settled after.
  const second = { ...evidence, reason: "unexplained-change", id: "77002" };
  expect(await on.hub.tell(on.issue, second as never)).toBe("taken");
  const pieces = [
    { ...evidence, issue: "PROJ-1" },
    { ...second, issue: "PROJ-1" },
  ];
  expect(jiraRows(await bindings.list())[0]).toMatchObject({
    evidence: pieces,
    hint: expect.stringMatching(/comment 77001.*history entry 77002/),
  });
  expect(cards()[0]?.reason).toContain("comment 77001) and 1 more");
  // However many sources there are, each piece is looked up once, and the first
  // one again for the card.
  const lookedUp = spyOn(world.hub.hub, "sourceItem");
  await bindings.list();
  expect(lookedUp).toHaveBeenCalledTimes(3);
  lookedUp.mockRestore();
  meetClocks(world);
  expect(await bindings.confirm(JIRA_INSTANCE, "operator")).toMatchObject({
    settled: [{ project: "PROJ", evidence: pieces }],
  });
  expect(await bindings.confirm(JIRA_INSTANCE, "operator")).not.toHaveProperty(
    "settled",
  );
  expect(cards()).toEqual([]);
  expect(jiraRows(await bindings.list())).toMatchObject([
    { state: "served" },
    { state: "served" },
  ]);
  await read(PROJECT_ID, 2);
  expect(await on.offered()).toEqual([
    `${PROJECT_ID}/20002`,
    `${PROJECT_ID}/20004`,
    `${OTHER_PROJECT_ID}/20003`,
  ]);
  // The same evidence is told again, and is known.
  const known = await on.hub.facts(on.issue, []);
  assert(known);
  expect(known.stopped).toBe(false);
  expect(known.confirmedAtMs).toBeGreaterThan(evidence.atMs);
  expect(await on.hub.tell(on.issue, evidence)).toBe("taken");
  expect(stops).toEqual([true, true, false]);
  expect(cards()).toEqual([]);
});

test("a Hub without the operations, or without an answer, leaves the claim to end without an agent", async () => {
  await using world = await openJiraHub();
  const on = await claimed(world);
  await using _running = on.running;
  const evidence = { reason: "unexplained-change", id: "9", atMs: 9 } as const;
  const enrollment = world.host.state.read();
  assert(enrollment);
  const refusals: unknown[] = [];
  /** The Hub of an earlier release has no such address. */
  const older: Pick<HubClient, "signed"> = {
    signed: async (path, ...rest) => {
      try {
        return await on.client.signed(
          path.replace("jira-claim", "jira-older"),
          ...rest,
        );
      } catch (error) {
        refusals.push(error);
        throw error;
      }
    },
  };
  const gone: Pick<HubClient, "signed"> = {
    signed: async () => {
      throw new HubRefusal("hub-unreachable", "lost");
    },
  };
  for (const [client, said] of [
    [older, "refused"],
    [gone, "silent"],
  ] as const) {
    const hub = jiraClaimHub(client, () => signerOf(enrollment));
    expect(await hub.facts(on.issue, ["1".repeat(32)])).toBeUndefined();
    expect(await hub.tell(on.issue, evidence)).toBe(said);
  }
  expect(refusals).toMatchObject([
    { code: "not-found" },
    { code: "not-found" },
  ]);
  // Another issue than the one it holds: refused, and nothing is stopped.
  const other = { ...on.issue, workId: on.issue.workId.replace(/1$/, "2") };
  expect(await on.hub.tell(other, evidence)).toBe("refused");
  expect(jiraRows(await world.intake.bindings.list())).toMatchObject([
    { state: "served" },
  ]);
});

test("more lease IDs than one question takes are asked in parts, and one lost part proves nothing", async () => {
  const asked: number[] = [];
  let failsAt = 9;
  const client = {
    async signed(_path: string, message: { payload: { leaseIds: string[] } }) {
      asked.push(message.payload.leaseIds.length);
      if (asked.length === failsAt) throw new Error("lost");
      return {
        payload: {
          confirmedAtMs: 1,
          settled: [],
          knownLeaseIds: message.payload.leaseIds.slice(0, 1),
        },
      };
    },
  } as unknown as HubClient;
  const hub = jiraClaimHub(client, () => ({}) as never);
  const issue = { workId: "w", attempt: 1, leaseId: "l" };
  const ids = Array.from({ length: 250 }, (_, n) => `lease-${n}`);
  expect((await hub.facts(issue, [...ids, ...ids]))?.knownLeaseIds).toEqual([
    "lease-0",
    "lease-100",
    "lease-200",
  ]);
  expect(asked).toEqual([100, 100, 50]);
  // Whoever writes markers cannot keep the claim busy with them.
  const many = Array.from({ length: 1_001 }, (_, n) => `lease-${n}`);
  expect(await hub.facts(issue, many)).toBeUndefined();
  expect(asked).toHaveLength(3);
  const gone = AbortSignal.abort();
  expect(await hub.facts(issue, ids, gone)).toBeUndefined();
  expect(asked).toHaveLength(4);
  failsAt = 6;
  expect(await hub.facts(issue, ids)).toBeUndefined();
});

test("the Hub ends a claimed attempt whose project was stopped before its launch", async () => {
  for (const isStopped of [true, false]) {
    await using world = await openJiraHub();
    const on = await claimed(world);
    await using _running = on.running;
    const { workId, attempt, leaseId } = on.issue;
    const evidence = { reason: "foreign-marker", id: "77001" } as const;
    if (isStopped)
      expect(await on.hub.tell(on.issue, { ...evidence, atMs: on.now() })).toBe(
        "taken",
      );
    using ledger = openLedger(
      join(world.scratch.directory, "host"),
      INSTANCE_ID,
      world.scratch.clock.now,
    );
    let starts = 0;
    const { grantRevision, evidenceRevision } = on.lease;
    const lease = {
      ...{ workId, attempt, leaseId },
      ...{ grantRevision, evidenceRevision },
    };
    const result = await ledger.perform(lease, launch, async () => {
      starts += 1;
      return { applied: launched };
    });
    const code = "code" in result ? result.code : undefined;
    expect([result.state, code, starts]).toEqual(
      isStopped
        ? ["not-started", "stale-revision", 0]
        : ["running", undefined, 1],
    );
    if (!isStopped) continue;
    // A final answer: the dispatcher takes its claim back, which the Hub admits,
    // and ends the attempt.
    expect(mayStartLater(result)).toBe(true);
    const back = {
      effectKind: "tracker.write",
      target: {
        sourceInstanceId: JIRA_INSTANCE,
        itemId: "20001",
        action: "state-transition",
        targetState: "To Do",
        bodyDigest: PATCH,
        bindingAuthorityGeneration: 1,
      },
    } as const;
    const proof = {
      kind: "tracker-write-applied",
      trackerRevision: 5,
      observedAtMs: 1,
    } as const;
    expect(
      await ledger.perform(lease, back, async () => ({ applied: proof })),
    ).toMatchObject({ state: "applied" });
    storeWork(world.hub, (db) => {
      expect(
        db
          .query("SELECT status FROM effect WHERE effect_kind='launch'")
          .values(),
      ).toEqual([["abandoned"]]);
    });
    await hostHub(
      openEnrollmentState(join(world.scratch.directory, "host"), INSTANCE_ID),
      { now: world.scratch.clock.now } as HostClock,
    ).release(on.issue as Grant, "source-ineligible");
    // It cost the issue no try, so after the word and the wait that follows such
    // an end the issue is offered again.
    await together(world, SOURCE_INELIGIBLE_COOLDOWN_MS);
    expect(await on.offered()).toEqual([]);
    await world.intake.bindings.confirm(JIRA_INSTANCE, "operator");
    expect(await on.offered()).toEqual([`${PROJECT_ID}/20001`]);
  }
});

test("a person reads before and after the word that more evidence came than is listed", async () => {
  await using world = await openJiraHub();
  const { bindings } = world.intake;
  const on = await claimed(world);
  await using _running = on.running;
  const atMs = on.now();
  const tell = async (from: number, to: number) => {
    for (let n = from; n <= to; n += 1)
      expect(
        await on.hub.tell(on.issue, {
          reason: "foreign-marker",
          id: String(77_000 + n),
          atMs,
        }),
      ).toBe("taken");
  };
  const said = async () => {
    const [row] = jiraRows(await bindings.list());
    const [card] =
      world.intake
        .sourceHealth([String(REPO_ID)])
        .sourceReads?.filter(({ name }) =>
          name.startsWith("stopped-project"),
        ) ?? [];
    const refused = await bindings.bind(PROJECT_ID, "operator").catch(String);
    return { row, texts: [JSON.stringify(row), card?.reason, String(refused)] };
  };
  await tell(1, 50);
  const full = await said();
  expect(full.row).toMatchObject({ evidence: { length: 50 } });
  for (const text of full.texts) expect(text).not.toMatch(/not listed|may be/);
  await tell(51, 52);
  const marked = await said();
  const notListed = expect.stringContaining("The rest is not listed");
  expect(marked.row).toMatchObject({
    evidence: { length: 50 },
    notListed,
    hint: notListed,
  });
  for (const text of marked.texts) {
    expect(text).toMatch(/not listed/);
    expect(text).toContain("five minutes before");
  }
  await together(world, 6 * MINUTE);
  expect(await bindings.confirm(JIRA_INSTANCE, "operator")).toMatchObject({
    settled: [{ project: "PROJ", evidence: { length: 50 }, notListed }],
  });
  // The word helps at once, also against what was never listed.
  await tell(1, 52);
  expect(on.stops.at(-1)).toBe(false);
  expect(jiraRows(await bindings.list())).toMatchObject([{ state: "served" }]);
});
