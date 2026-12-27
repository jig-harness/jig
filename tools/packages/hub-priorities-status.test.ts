// Scope: the `priorities.status` viewer read on a real Hub: what a viewer of the
// whole fleet gets, and that nobody with a narrower grant learns of it.
import { expect, test } from "bun:test";
import type { PrioritiesOverview } from "../../packages/hub/src/program/priorities-overview.ts";
import { HEALTH_USE_PATH } from "../../packages/protocol/src/health-use.ts";
import {
  isPrioritiesStatusReply,
  MAX_PRIORITY_LIST,
  MAX_PRIORITY_PROBLEMS,
  MAX_PRIORITY_TEXT,
  PRIORITIES_STATUS_PATH,
  type PrioritiesStatusReply,
} from "../../packages/protocol/src/priorities-status.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import { ALICE, asAlice, frame } from "./hub-viewer-requests.ts";

const REPO_A = { repositoryId: "12345", repoId: "sample/widgets" };
const REPO_B = { repositoryId: "67890", repoId: "sample/other" };
const WORK_ID = "issue:github.com:12345:7";
const OVERVIEW: PrioritiesOverview = {
  individual: { revision: 8, actor: "operator", keptAtMs: 5 },
  records: [
    {
      level: "individual",
      scope: "owner",
      revision: 8,
      repositories: [REPO_A.repoId, REPO_B.repoId],
      objectives: [
        {
          name: "x".repeat(MAX_PRIORITY_TEXT + 1),
          lane: "core",
          share: 0.333333,
          started: 1,
          work: [WORK_ID],
        },
      ],
    },
  ],
  weekStartMs: 1_000,
  lanes: [{ lane: "core", share: 0.5, started: 1 }],
  holds: [{ repository: REPO_A.repoId, held: ["work in no objective"] }],
  urgent: 2,
  highBugs: 3,
  unallocated: 4,
  problems: Array.from({ length: MAX_PRIORITY_PROBLEMS + 1 }, () => "why"),
};

async function openStatus(name: string, overview?: PrioritiesOverview) {
  const scratch = enrollmentScratch();
  const hub = await openHub(scratch, name, {
    repositories: [REPO_A, REPO_B],
    ...(overview ? { prioritiesOverview: () => overview } : {}),
  });
  return {
    allow: (more: object = {}) =>
      hub.admin.allowViewer({
        viewer: ALICE,
        capabilities: ["work.read", "health.read"],
        repositories: [REPO_A.repoId, REPO_B.repoId],
        fleetScope: "all",
        lifetimeMs: 86_400_000,
        actor: "operator",
        ...more,
      }),
    async read() {
      const response = await fetch(
        `${hub.listeners.feed?.origin}${PRIORITIES_STATUS_PATH}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...asAlice },
          body: JSON.stringify(frame("priorities.status", {})),
        },
      );
      const body = (await response.json()) as PrioritiesStatusReply;
      return { status: response.status, body };
    },
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

test("a viewer of the whole fleet reads the priorities, within the limits of the reply", async () => {
  await using hub = await openStatus("priorities-status", OVERVIEW);
  await hub.allow();
  const { status, body } = await hub.read();
  expect(status).toBe(200);
  expect(isPrioritiesStatusReply(body)).toBe(true);
  expect(body.payload).toMatchObject({
    weekStartMs: 1_000,
    individualRevision: 8,
    records: [
      {
        revision: 8,
        repositories: [REPO_A.repoId, REPO_B.repoId],
        objectives: [{ sharePercent: 33, started: 1, work: [WORK_ID] }],
      },
    ],
    lanes: [{ lane: "core", sharePercent: 50, started: 1 }],
    holds: [{ repository: REPO_A.repoId, held: ["work in no objective"] }],
    urgent: 2,
    highBugs: 3,
    unallocated: 4,
  });
  expect(body.payload.problems).toHaveLength(MAX_PRIORITY_PROBLEMS);
});

test("a record too long for the reply is cut and says so", async () => {
  const [record] = OVERVIEW.records;
  if (!record) throw new Error("Missing test record");
  const long = {
    ...OVERVIEW,
    records: [
      {
        ...record,
        objectives: Array.from(
          { length: MAX_PRIORITY_LIST + 1 },
          () => record.objectives[0] ?? { ...record.objectives },
        ),
      },
    ],
  } as PrioritiesOverview;
  await using hub = await openStatus("priorities-long", long);
  await hub.allow();
  const { status, body } = await hub.read();
  expect(status).toBe(200);
  expect(isPrioritiesStatusReply(body)).toBe(true);
  expect(body.payload.records[0]?.objectives).toHaveLength(MAX_PRIORITY_LIST);
  expect(body.payload.problems[0]).toContain("leaves out");
});

test("large valid records leave room for the omission and hold messages", async () => {
  const [record] = OVERVIEW.records;
  const [objective] = record?.objectives ?? [];
  if (!record || !objective) throw new Error("Missing test objective");
  const overview: PrioritiesOverview = {
    ...OVERVIEW,
    records: Array.from({ length: 3 }, (_, i) => ({
      ...record,
      level: "repository",
      scope: `sample/scope-${i}`,
      objectives: Array.from({ length: MAX_PRIORITY_LIST }, (_, j) => ({
        ...objective,
        name: `${j}-${"界".repeat(350)}`,
      })),
    })),
  };
  await using hub = await openStatus("priorities-bytes", overview);
  await hub.allow();
  const { status, body } = await hub.read();
  expect(status).toBe(200);
  expect(isPrioritiesStatusReply(body)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(1_048_576);
  expect(body.payload.problems[0]).toContain("leaves out");
  expect(body.payload.holds).toEqual(OVERVIEW.holds);
});

test("a narrower viewer gets the answer of a Hub without priorities", async () => {
  await using hub = await openStatus("priorities-narrow", OVERVIEW);
  for (const narrower of [
    { repositories: [REPO_A.repoId] },
    { fleetScope: "none" },
  ]) {
    await hub.allow(narrower);
    expect((await hub.read()).status).toBe(404);
  }
  await hub.allow({ capabilities: ["work.read"] });
  expect((await hub.read()).status).toBe(403);
  await using without = await openStatus("priorities-without");
  await without.allow();
  expect((await without.read()).status).toBe(404);
});

test("fleet-wide reads withhold results when native names identify different repositories", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "ambiguous-native", {
    repositories: [REPO_A, { ...REPO_B, repoId: REPO_A.repoId }],
    prioritiesOverview: () => OVERVIEW,
  });
  await hub.admin.allowViewer({
    viewer: ALICE,
    capabilities: ["work.read", "health.read"],
    repositories: [REPO_A.repoId],
    fleetScope: "all",
    lifetimeMs: 86_400_000,
    actor: "operator",
  });
  const read = (path: string, kind: string) =>
    fetch(`${hub.listeners.feed?.origin}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...asAlice },
      body: JSON.stringify(frame(kind, {})),
    });
  const health = await read(HEALTH_USE_PATH, "health.use");
  const priorities = await read(PRIORITIES_STATUS_PATH, "priorities.status");
  expect({
    health: await health.json(),
    priorities: priorities.status,
  }).toMatchObject({
    health: { payload: { withheld: true, hosts: [], waitingForHost: 0 } },
    priorities: 404,
  });
});
