// Scope: a host that went away after it claimed a dispatched Linear issue. The
// issue still shows that claim, and the returned try goes on with it unless
// somebody changed the issue since.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import {
  type ClaimWorld,
  now,
  openClaimWorld,
  WORK_ID,
} from "./hub-linear-claim-world.ts";
import { personEdit, VIEWER_A } from "./hub-linear-e2e-fixture.ts";

const TODO = { id: "st-todo", name: "Todo", type: "unstarted" } as const;
const PERSON = { id: "user-p", displayName: "A person" };

async function edit(
  world: ClaimWorld,
  {
    labels,
    title,
    ...change
  }: Parameters<typeof personEdit>[1] & { labels?: string[]; title?: string },
) {
  Object.assign(world.issue, labels && { labels }, title && { title });
  const { updatedAt } = world.issue;
  const later = new Date(Date.parse(updatedAt) + 1_000).toISOString();
  personEdit(world.issue, change, later);
  await world.pollLinear();
}

/** The host claims the issue in Linear, and is never heard of again. */
async function loseHost(world: ClaimWorld) {
  const { offer, grant } = await world.host.claimNewest();
  await world.host.linear?.claim(
    offer,
    grant,
    new AbortController().signal,
    {},
  );
  expect(world.issue).toMatchObject({
    state: { name: "In Progress" },
    assignee: VIEWER_A,
  });
  // No label starts it, so only the dispatch can bring it back.
  await edit(world, { labels: [] });
  {
    using db = new Database(world.hub.config.databasePath, { readwrite: true });
    db.run("UPDATE attempt SET expires_ms=1 WHERE terminal IS NULL");
  }
  expect(await world.storage.lapseAttempts()).toMatchObject({
    value: [{ workId: WORK_ID, attempt: 1, givenBack: true }],
  });
}

async function isOffered(world: ClaimWorld) {
  const source = world.intake.issues;
  if (!source) throw new Error("No issue source is configured");
  await createPickups({
    storage: world.storage,
    clock: { wallMs: now, sleep: async () => "elapsed" },
    source,
    inTurn: (run) => run(),
    random: randomBytes,
  }).evaluate(AbortSignal.timeout(5_000));
  const work = world.storage.workItem(WORK_ID, ["1001"]);
  return work?.offeredUntilMs !== undefined;
}

test("the claim of a host that went away does not keep the returned try back", async () => {
  await using world = await openClaimWorld();
  await loseHost(world);
  await edit(world, { title: "Another title" });
  expect(await isOffered(world)).toBe(true);
  await world.host.takeNewest(new AbortController().signal);
  expect(world.host.events).toContainEqual(
    expect.objectContaining({
      event: "started",
      details: expect.objectContaining({ attempt: 2 }),
    }),
  );
}, 40_000);

test.each([
  ["a person took it", [{ assignee: PERSON }]],
  [
    "a person put it back and took it again under the same names",
    [
      { state: TODO, assignee: null },
      { state: { id: "st-progress", name: "In Progress", type: "started" } },
      { assignee: VIEWER_A },
    ],
  ],
] as const)(
  "the returned try waits when %s",
  async (_, changes) => {
    await using world = await openClaimWorld();
    await loseHost(world);
    for (const change of changes) await edit(world, change);
    expect(await isOffered(world)).toBe(false);
    await edit(world, { state: TODO, assignee: null });
    expect(await isOffered(world)).toBe(true);
  },
  40_000,
);
