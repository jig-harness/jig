// Scope: a dispatcher that finds another server at work in a Jira project tells
// its Hub over the signed connection. The Hub offers nothing new there, says
// which project, why and what to run, and goes on once the operator confirms.
import { strict as assert } from "node:assert";
import { expect, setDefaultTimeout, test } from "bun:test";
import { jiraClaimHub } from "../../packages/dispatcher/src/publisher/jira-claim-hub.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import {
  createHubClient,
  type HubClient,
} from "../../packages/protocol/src/hub-client.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { signerOf } from "./hub-effects-fixture.ts";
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
  type World,
} from "./hub-jira-offers.ts";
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
      const { payload } = answer as { payload: { stopped?: boolean } };
      if (payload.stopped !== undefined) stops.push(payload.stopped);
      return answer;
    },
  };
  const [event] = served.events;
  assert(event && "workId" in event.payload);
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
  });

  const evidence = {
    reason: "foreign-marker",
    id: "77001",
    atMs: on.now() + 1,
  } as const;
  expect(await on.hub.tell(on.issue, evidence)).toBe(true);
  expect(stops).toEqual([true]);
  const rows = jiraRows(await bindings.list());
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({
    state: "another-hub",
    project: "PROJ",
    evidence: [{ issue: "PROJ-1", reason: "foreign-marker", id: "77001" }],
  });
  expect(rows[0]).not.toHaveProperty("mayBeMore");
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
  expect(await on.hub.tell(on.issue, second as never)).toBe(true);
  const pieces = [
    { ...evidence, issue: "PROJ-1" },
    { ...second, issue: "PROJ-1" },
  ];
  expect(jiraRows(await bindings.list())[0]).toMatchObject({
    evidence: pieces,
    hint: expect.stringMatching(/comment 77001.*history entry 77002/),
  });
  expect(cards()[0]?.reason).toContain("comment 77001) and 1 more");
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
  expect(known.confirmedAtMs).toBeGreaterThan(evidence.atMs);
  expect(await on.hub.tell(on.issue, evidence)).toBe(true);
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
  for (const client of [older, gone]) {
    const hub = jiraClaimHub(client, () => signerOf(enrollment));
    expect(await hub.facts(on.issue, ["1".repeat(32)])).toBeUndefined();
    expect(await hub.tell(on.issue, evidence)).toBe(false);
  }
  expect(refusals).toMatchObject([
    { code: "not-found" },
    { code: "not-found" },
  ]);
  // Another issue than the one it holds: refused, and nothing is stopped.
  const other = { ...on.issue, workId: on.issue.workId.replace(/1$/, "2") };
  expect(await on.hub.tell(other, evidence)).toBe(false);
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
