// Scope: setting up teams with a token, on a whole Hub: who may, what a trial
// tells, what a write changes and what it cannot, what the history keeps, and
// that whoever may not learns nothing. The decisions themselves, on each engine,
// are in tools/design/hub-storage-teams.test.ts.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  type ListedTeam,
  MAX_TEAM_WRITES_PER_HOUR,
  MAX_TEAMS_REPLY_BYTES,
  TEAM_ROUTES,
  type TeamCalls,
  type TeamChange,
} from "../../packages/protocol/src/teams.ts";
import {
  enrollmentScratch,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { nameOf, signedIn } from "./hub-oidc-fixture.ts";
import {
  ADMINS,
  NORTH,
  openTeams,
  RIGHTS,
  SOUTH,
  teamGroup,
} from "./hub-teams-fixture.ts";
import { kept } from "./hub-viewer-questions.ts";
import {
  ALICE,
  ask,
  asAlice,
  bearer,
  browser,
  frame,
  HOUR,
  issue,
  principalOfAlice,
  terms,
} from "./hub-viewer-requests.ts";
import { storeWork, WIDGETS } from "./hub-work-fixture.ts";

// Each test starts a whole Hub, and a busy disk holds that up.
setDefaultTimeout(60_000);

type Name = keyof TeamCalls;
type Asked<Kind extends Name> = TeamCalls[Kind]["request"]["payload"];
type Told = { readonly code?: string; readonly reason?: string };
/** Every field that a test reads by name. Each answer has some of them. */
type Answer = Told & {
  readonly applied: boolean;
  readonly team: { readonly teamRevision: number };
  readonly teams: readonly ListedTeam[];
  readonly changes: readonly TeamChange[];
  readonly nextCursor: string | null;
};

/** One call about teams, by the method and path that the Hub describes. */
async function call(
  hub: TestHub,
  headers: Record<string, string>,
  name: Name,
  payload: object,
) {
  const [{ method, path }] = TEAM_ROUTES[name].endpoints;
  const response = await fetch(`${hub.listeners.feed.origin}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(frame(name, payload)),
  });
  const body = (await response.json()) as Answer & { payload?: Answer };
  if (response.status === 200)
    expect(TEAM_ROUTES[name].replies[0].check(body)).toBe(true);
  return { status: response.status, ...(body.payload ?? body) };
}

const SETS_UP = {
  ...terms,
  capabilities: ["fleet.read", "teams.configure"],
  fleetScope: "all",
} as const;

/** Alice sets up teams, with as many tokens as she wants. */
async function configurer(hub: TestHub) {
  await hub.admin.allowViewer(SETS_UP);
  const token = async (
    capabilities?: readonly ("fleet.read" | "teams.configure")[],
  ) => {
    const made = await hub.admin.issueToken({
      viewer: ALICE,
      tokenClass: "human-cli",
      label: "teams",
      lifetimeMs: 20 * HOUR,
      ...(capabilities ? { capabilities } : {}),
    });
    return { ...made, headers: bearer(made.token) };
  };
  const { tokenId, headers } = await token(SETS_UP.capabilities);
  let keys = 0;
  return {
    tokenId,
    headers,
    token,
    call: <Kind extends Name>(
      name: Kind,
      payload: Omit<Asked<Kind>, "idempotencyKey"> & {
        readonly idempotencyKey?: string;
      },
      as: Record<string, string> = headers,
    ) =>
      call(hub, as, name, {
        ...(name === "teams.list" || name === "teams.history"
          ? {}
          : { idempotencyKey: `key-${++keys}` }),
        ...payload,
      }),
  };
}

const opened = async (
  scratch: Scratch,
  options?: Parameters<typeof openTeams>[1],
) => {
  const scene = await openTeams(scratch, options);
  return { scene, carol: await configurer(scene.hub) };
};
const refusal = (status: number, code: string) =>
  expect.objectContaining({ status, code });
type Person = Pick<Awaited<ReturnType<typeof signedIn>>, "read">;
const machinesOf = async (person: Person) => {
  const { payload } = await person.read("/feed/fleet/hosts", "host.capacity");
  return (payload as unknown as { items: { hostId: string }[] }).items
    .map(({ hostId }) => hostId)
    .toSorted();
};
/** What the Hub stores, without when a token was last seen. */
const stored = (hub: TestHub) => kept(hub).event_record;

test("a trial names what each group gains and stores nothing, and the write does it and is told in the history", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  const { hub, ids } = scene;
  const guest = await signedIn(hub, "guest", ["guests"]);
  expect(await machinesOf(guest)).toEqual([]);
  const wish = {
    teamId: "west",
    groups: ["guests", "admins", "cooks"],
    hostIds: [ids.north],
    idempotencyKey: "west",
  };
  const before = kept(hub);
  const trial = await carol.call("teams.create", { ...wish, dryRun: true });
  expect(trial).toMatchObject({
    status: 200,
    applied: false,
    groups: ["admins", "cooks", "guests"].map((group) => ({
      group,
      gains: [ids.north],
      loses: [],
    })),
    // One sees every machine by its settings, and one is in no entry.
    withoutGrant: ["admins", "cooks"],
  });
  expect(kept(hub)).toEqual(before);
  expect(await machinesOf(guest)).toEqual([]);

  scratch.advance(1_000);
  const atMs = scratch.clock.now();
  // The trial did not use up the key.
  const made = await carol.call("teams.create", wish);
  const team = { groups: ["admins", "cooks", "guests"], hostIds: [ids.north] };
  expect(made).toMatchObject({
    status: 200,
    applied: true,
    team: { teamId: "west", teamRevision: 1, status: "active", ...team },
  });
  expect(await machinesOf(guest)).toEqual([ids.north]);

  const replaced = { ...team, groups: ["guests"] };
  await carol.call("teams.replace", {
    teamId: "west",
    expectedTeamRevision: 1,
    ...replaced,
  });
  await carol.call("teams.remove", { teamId: "west", expectedTeamRevision: 2 });
  expect(await machinesOf(guest)).toEqual([]);
  const { changes } = await carol.call("teams.history", { limit: 3 });
  const by = { principalId: ALICE, tokenId: carol.tokenId };
  const told = { teamId: "west", atMs, by, damaged: false };
  expect(changes).toEqual([
    { ...told, teamRevision: 3, before: replaced, after: null },
    { ...told, teamRevision: 2, before: team, after: replaced },
    { ...told, teamRevision: 1, before: null, after: team },
  ]);
});

test("a trial counts what a group keeps by another team, and names what it loses", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  const { ids } = scene;
  await scene.setTeam("both", ["north-people"], ["south"]);
  const trial = await carol.call("teams.replace", {
    teamId: "north",
    expectedTeamRevision: 1,
    groups: ["north-people", "south-people"],
    hostIds: [ids.south],
    dryRun: true,
  });
  expect(trial).toMatchObject({
    // Each of them already sees south, by another team.
    groups: [{ group: "north-people", gains: [], loses: [ids.north] }],
    withoutGrant: [],
  });
  expect(
    await carol.call("teams.remove", {
      teamId: "south",
      expectedTeamRevision: 1,
      dryRun: true,
    }),
  ).toMatchObject({
    groups: [{ group: "south-people", gains: [], loses: [ids.south] }],
  });
});

test("of two writes on one revision one is made, and the other is stale until it reads again", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  const { ids } = scene;
  const second = await carol.token(SETS_UP.capabilities);
  const write = (hostIds: string[], as?: Record<string, string>) =>
    carol.call(
      "teams.replace",
      {
        teamId: "north",
        expectedTeamRevision: 1,
        groups: [NORTH.group],
        hostIds,
      },
      as,
    );
  const answers = await Promise.all([
    write([]),
    write([ids.south], second.headers),
  ]);
  expect(answers.map(({ status }) => status).toSorted()).toEqual([200, 409]);
  expect(answers).toContainEqual(refusal(409, "stale-revision"));
  const { teams } = await carol.call("teams.list", {});
  expect(teams).toMatchObject([
    { teamId: "north", teamRevision: 2 },
    { teamId: "south", teamRevision: 1 },
  ]);
  const same = { groups: [NORTH.group], hostIds: [] };
  // A name in use is not made again, also when only its record is damaged.
  const stale = refusal(409, "stale-revision");
  expect(
    await carol.call("teams.create", { teamId: "north", ...same }),
  ).toEqual(stale);
  scene.damage("north", "cut");
  expect(
    await carol.call("teams.create", { teamId: "north", ...same }),
  ).toEqual(stale);
  expect((await carol.call("teams.list", {})).teams[0]).toEqual({
    teamId: "north",
    teamRevision: 2,
    status: "damaged",
  });
  expect(
    await carol.call("teams.replace", {
      teamId: "north",
      expectedTeamRevision: 2,
      ...same,
    }),
  ).toMatchObject({ status: 200, team: { teamRevision: 3 } });
  for (const teamId of ["absent", "west"])
    expect(
      await carol.call("teams.remove", { teamId, expectedTeamRevision: 1 }),
    ).toEqual(refusal(404, "not-found"));
});

test("a repeated key changes nothing again and has its first answer", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  const { hub, ids } = scene;
  const wish = {
    teamId: "west",
    groups: ["guests"],
    hostIds: [ids.north],
    idempotencyKey: "once",
  };
  const twice = await Promise.all([
    carol.call("teams.create", wish),
    carol.call("teams.create", wish),
  ]);
  const [first] = twice;
  expect(first).toMatchObject({ status: 200, team: { teamRevision: 1 } });
  expect(twice[1]).toEqual(first);
  await carol.call("teams.remove", { teamId: "west", expectedTeamRevision: 1 });
  const before = stored(hub);
  expect(await carol.call("teams.create", wish)).toEqual(first);
  const reused = refusal(409, "key-reused");
  for (const other of [
    { ...wish, hostIds: [] },
    { ...wish, teamId: "east" },
    { ...wish, dryRun: true },
  ])
    expect(await carol.call("teams.create", other)).toEqual(reused);
  expect(stored(hub)).toEqual(before);
});

test("whoever may not set up teams changes nothing, and is told the same about every name", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  const { hub, ids } = scene;
  const session = async (sub: string, group: string) => {
    const person = await signedIn(hub, sub, [group]);
    const { payload } = await person.read(
      "/feed/tokens/issue",
      "viewer.token.issue",
      issue("agent", { capabilities: RIGHTS }).payload,
    );
    return bearer(payload.token);
  };
  await hub.admin.allowViewer({
    ...terms,
    viewer: "service:bot",
    capabilities: ["fleet.read"],
    fleetScope: "all",
  });
  const service = await hub.admin.issueToken({
    viewer: "service:bot",
    tokenClass: "service-read",
    label: "bot",
    lifetimeMs: HOUR,
  });
  const people = {
    "a member": await session("alice", NORTH.group),
    "somebody in no team": await session("guest", "guests"),
    "somebody who sees every machine": await session("ada", ADMINS.group),
    "a service": bearer(service.token),
    "a token that does not name the right": (await carol.token()).headers,
    "a token that reads": (await carol.token(["fleet.read"])).headers,
  };
  const asks: readonly [Name, (teamId: string) => object][] = [
    ["teams.history", () => ({})],
    [
      "teams.create",
      (teamId) => ({ teamId, groups: [NORTH.group], hostIds: [ids.north] }),
    ],
    [
      "teams.replace",
      (teamId) => ({
        teamId,
        expectedTeamRevision: 1,
        groups: ["guests"],
        hostIds: [ids.north, "nobody"],
      }),
    ],
    ["teams.remove", (teamId) => ({ teamId, expectedTeamRevision: 1 })],
  ];
  const before = stored(hub);
  for (const [who, headers] of Object.entries(people))
    for (const [name, payload] of asks) {
      const told = [];
      for (const teamId of ["south", "absent"])
        for (const more of [{}, { dryRun: true }]) {
          if (name === "teams.history" && "dryRun" in more) continue;
          const { status, code, reason } = await call(hub, headers, name, {
            ...(name === "teams.history" ? {} : { idempotencyKey: "from-us" }),
            ...payload(teamId),
            ...more,
          });
          told.push({ who, name, status, code, reason });
        }
      expect(new Set(told.map((one) => JSON.stringify(one))).size).toBe(1);
      expect(told[0]).toMatchObject({ status: 403, code: "outside-scope" });
    }
  expect(stored(hub)).toEqual(before);

  // Nor does a page or the front reach these calls, whoever is behind it.
  for (const headers of [asAlice, await browser(hub)])
    for (const name of Object.keys(TEAM_ROUTES) as Name[])
      expect((await call(hub, headers, name, {})).status).toBe(403);

  // A member reads the name and the machines of their own teams, and no more.
  const lists = async (who: keyof typeof people) =>
    (await call(hub, people[who], "teams.list", {})).teams;
  expect(await lists("a member")).toEqual([
    { teamId: "north", hostIds: [ids.north] },
  ]);
  for (const who of Object.keys(people) as (keyof typeof people)[])
    if (who !== "a member") expect(await lists(who)).toEqual([]);
  // A machine that has left is no more in their answer than on their page.
  await hub.admin.revokeHost({ hostId: ids.north, actor: "operator" });
  expect(await lists("a member")).toEqual([{ teamId: "north", hostIds: [] }]);
  expect((await carol.call("teams.list", {})).teams[0]).toMatchObject({
    hostIds: [ids.north],
  });
});

test("a member's list has no team and no machine from a group that shows no machines", async () => {
  using scratch = enrollmentScratch();
  const readers = teamGroup("readers", { capabilities: ["work.read"] });
  const { scene, carol } = await opened(scratch, {
    grants: [NORTH, SOUTH, readers],
  });
  await using _ = scene;
  const { hub, ids } = scene;
  await carol.call("teams.create", {
    teamId: "west",
    groups: [readers.group],
    hostIds: [ids.north, ids.south],
  });
  const person = await signedIn(hub, "guest", [SOUTH.group, readers.group]);
  const { payload } = await person.read(
    "/feed/tokens/issue",
    "viewer.token.issue",
    issue("agent", { capabilities: RIGHTS }).payload,
  );
  const list = await call(hub, bearer(payload.token), "teams.list", {});
  expect(list.teams).toEqual([{ teamId: "south", hostIds: [ids.south] }]);
});

test("the right is given to a person who sees every machine, and a token has it only by name", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  const { hub } = scene;
  const no = { failure: { code: "outside-scope" } };
  for (const less of [
    { fleetScope: "none" },
    { capabilities: ["work.read", "teams.configure"] },
    { viewer: "service:bot" },
  ] as const)
    await expect(
      hub.admin.allowViewer({ ...SETS_UP, ...less }),
    ).rejects.toMatchObject(no);
  expect((await carol.token()).capabilities).toEqual(["fleet.read"]);
  // Alone it would be a token that sets up machines which it does not see.
  await expect(carol.token(["teams.configure"])).rejects.toMatchObject(no);
  const page = await ask(
    hub,
    "feed",
    "/feed/tokens/issue",
    await browser(hub),
    issue("page", { capabilities: SETS_UP.capabilities }),
  );
  expect(page).toMatchObject({
    status: 200,
    payload: { capabilities: SETS_UP.capabilities },
  });

  // A stored scope that no `allow` makes does not set up teams either.
  const scopeIs = (fleetScope: string) =>
    storeWork(hub, (db) =>
      db.run(
        `UPDATE event_record SET body=json_set(body,'$.fleetScope','${fleetScope}')
         WHERE family='viewer' AND entity='${principalOfAlice}'`,
      ),
    );
  scopeIs("none");
  const history = await carol.call("teams.history", {});
  expect(history).toEqual(refusal(403, "outside-scope"));
  scopeIs("all");
  expect((await carol.call("teams.history", {})).status).toBe(200);

  // Taken from the person, it is gone from the token too.
  const same = { teamId: "west", groups: ["guests"], hostIds: [] };
  expect((await carol.call("teams.create", same)).status).toBe(200);
  await hub.admin.allowViewer({ ...SETS_UP, capabilities: ["fleet.read"] });
  expect(
    await carol.call("teams.remove", {
      teamId: "west",
      expectedTeamRevision: 1,
    }),
  ).toEqual(refusal(403, "outside-scope"));
  await hub.admin.allowViewer({
    ...SETS_UP,
    capabilities: ["fleet.read"],
    fleetScope: "none",
  });
  expect((await carol.call("teams.history", {})).status).toBe(403);
});

test("a machine that a write takes away is gone before the answer, and the open page starts over", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  const { hub, ids } = scene;
  const alice = await signedIn(hub, "alice", [NORTH.group]);
  const { payload } = await alice.read("/feed/snapshot", "viewer.snapshot", {
    views: ["work"],
  });
  const { cursor } = payload as unknown as { cursor: string };
  const held = alice.read("/feed/changes", "viewer.changes", {
    cursor,
    waitMs: 30_000,
  });
  const loses = {
    teamId: "north",
    expectedTeamRevision: 1,
    groups: [NORTH.group],
    hostIds: [],
    idempotencyKey: "loses",
  };
  // What ends her other calls in flight, before the answer.
  let woken = 0;
  const end = hub.viewers.directory.subscribe(nameOf("alice"), "", () => {
    woken += 1;
  });
  // The write is made, and its answer is lost with one partition behind.
  const storage = hub.hub as { resumeGrants: typeof hub.hub.resumeGrants };
  const { resumeGrants } = storage;
  storage.resumeGrants = async () => ({ ok: false, code: "busy" });
  try {
    expect((await carol.call("teams.replace", loses)).status).not.toBe(200);
    expect(woken).toBe(1);
  } finally {
    end();
    storage.resumeGrants = resumeGrants;
  }
  expect(await held).toMatchObject({
    status: 200,
    payload: {
      reset: true,
      scopeInvalidation: { reason: "grant-narrowed" },
    },
  });
  expect(await machinesOf(alice)).toEqual([]);
  expect(hub.hub.unconfirmedDirectoryGrants()).not.toEqual([]);
  // Sent again it is not made again, and is answered only once all have it.
  expect(await carol.call("teams.replace", loses)).toMatchObject({
    status: 200,
    team: { teamRevision: 2 },
  });
  expect(hub.hub.unconfirmedDirectoryGrants()).toEqual([]);
  // Of two machines one goes, and the other stays.
  await carol.call("teams.replace", {
    ...loses,
    expectedTeamRevision: 2,
    hostIds: [ids.north, ids.south],
    idempotencyKey: "gains",
  });
  expect(await machinesOf(alice)).toHaveLength(2);
  await carol.call("teams.replace", {
    ...loses,
    expectedTeamRevision: 3,
    hostIds: [ids.south],
    idempotencyKey: "one",
  });
  expect(hub.hub.unconfirmedDirectoryGrants()).toEqual([]);
  expect(await machinesOf(alice)).toEqual([ids.south]);
});

/** The same numbers on every run. */
function drawn(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return Math.floor((state / 2 ** 31) * below);
  };
}

test("no write gives anybody a repository or a capability", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch, {
    grants: [
      {
        ...NORTH,
        repositories: [WIDGETS.repoId],
        capabilities: ["fleet.read"],
      },
      SOUTH,
      { ...teamGroup("guests"), capabilities: ["health.read"] },
      ADMINS,
    ],
  });
  await using _ = scene;
  const { hub, ids } = scene;
  const groups = [NORTH.group, SOUTH.group, "guests", ADMINS.group];
  const people = await Promise.all(
    [...groups.map((one) => [one]), groups].map((of, index) =>
      signedIn(hub, `person-${index}`, of),
    ),
  );
  /** Each pair of repositories and capabilities that somebody holds. */
  const rights = () =>
    people.map(({ cookie }, index) => {
      const session = cookie.Cookie.replace("__Host-jig_session=", "");
      const grant = hub.viewers.directory.currentGrant(
        nameOf(`person-${index}`),
        createHash("sha256").update(session).digest("hex"),
      );
      assert(grant.ok && grant.value.parts?.length);
      return grant.value.parts.map(({ capabilities, repositories }) => ({
        capabilities,
        repositories,
      }));
    });
  const before = rights();
  const draw = drawn(5125);
  const some = <T>(all: readonly T[]) => all.filter(() => draw(2) === 1);
  const NAMES = ["north", "south", "work.merge", "acme"];
  let made = 0;
  for (let round = 0; round < 40; round += 1) {
    const teamId = NAMES[draw(NAMES.length)] ?? "north";
    const { teams } = await carol.call("teams.list", {});
    const known = teams.find((one) => one.teamId === teamId);
    const revision = known && "teamRevision" in known && known.teamRevision;
    const wish = {
      teamId,
      // A repository and a capability are only words for a group here.
      groups: [
        "work.operate",
        ...some([...groups, WIDGETS.repoId, "fleet.admin"]),
      ],
      hostIds: some([ids.north, ids.south]),
    };
    const answer = revision
      ? draw(3) === 0
        ? await carol.call("teams.remove", {
            teamId,
            expectedTeamRevision: revision,
          })
        : await carol.call("teams.replace", {
            ...wish,
            expectedTeamRevision: revision,
          })
      : await carol.call("teams.create", wish);
    expect(answer.status).toBe(200);
    made += 1;
    expect(rights()).toEqual(before);
  }
  expect(made).toBe(40);
  // And no message has a place for one.
  const kept_ = stored(hub);
  const wish = { teamId: "more", groups: ["guests"], hostIds: [] };
  for (const more of [
    { repositories: [WIDGETS.repoId] },
    { capabilities: ["work.operate"] },
    { fleetScope: "all" },
    { members: [principalOfAlice] },
    { groups: [{ group: "guests", capabilities: ["work.operate"] }] },
  ])
    expect(
      await call(hub, carol.headers, "teams.create", {
        idempotencyKey: "more",
        ...wish,
        ...more,
      }),
    ).toEqual(refusal(400, "invalid-request"));
  expect(stored(hub)).toEqual(kept_);
});

test("a trial refuses what the write refuses, and the reason names the machine", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  const { hub, ids } = scene;
  await hub.admin.revokeHost({ hostId: ids.south, actor: "operator" });
  const before = stored(hub);
  const wish = { teamId: "west", groups: ["guests"], hostIds: [] };
  const invalid = (reason: string) =>
    expect.objectContaining({ status: 400, code: "invalid-request", reason });
  for (const dryRun of [true, false]) {
    for (const hostId of [ids.south, "nobody"])
      expect(
        await carol.call("teams.create", {
          ...wish,
          hostIds: [ids.north, hostId],
          dryRun,
        }),
      ).toEqual(invalid(`no enrolled machine has the ID ${hostId}`));
    expect(
      await carol.call("teams.create", { ...wish, teamId: "north", dryRun }),
    ).toEqual(refusal(409, "stale-revision"));
    expect(
      await carol.call("teams.replace", {
        ...wish,
        expectedTeamRevision: 1,
        dryRun,
      }),
    ).toEqual(refusal(404, "not-found"));
    // Within the size of a write of teams, and past that of other calls.
    const many = Array.from({ length: 200 }, (__, n) =>
      `${n}-`.padEnd(128, "x"),
    );
    expect(
      await carol.call("teams.create", { ...wish, hostIds: many, dryRun }),
    ).toEqual(invalid(`no enrolled machine has the ID ${many[0]}`));
  }
  for (const wrong of [
    { groups: [] },
    { groups: Array.from({ length: 21 }, (__, n) => `group-${n}`) },
    { teamId: "West end" },
  ])
    expect(await carol.call("teams.create", { ...wish, ...wrong })).toEqual(
      refusal(400, "invalid-request"),
    );
  expect(stored(hub)).toEqual(before);
});

test("the list and the history come in pages, each cursor for its own call and token", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  for (const teamId of ["a", "b", "c"]) {
    // Two changes of one moment stand in a fixed order.
    if (teamId === "c") scratch.advance(1_000);
    await carol.call("teams.create", { teamId, groups: ["g"], hostIds: [] });
  }
  const pages = async (name: "teams.list" | "teams.history", limit: number) => {
    const read: string[] = [];
    let pageCursor: string | undefined;
    do {
      const answer: Answer = await carol.call(name, {
        limit,
        ...(pageCursor ? { pageCursor } : {}),
      });
      const rows = answer.teams ?? answer.changes;
      expect(rows.length).toBeLessThanOrEqual(limit);
      read.push(...rows.map(({ teamId }) => teamId));
      pageCursor = answer.nextCursor ?? undefined;
    } while (pageCursor);
    return read;
  };
  for (const limit of [1, 2, 5, 200]) {
    expect(await pages("teams.list", limit)).toEqual([
      "a",
      "b",
      "c",
      "north",
      "south",
    ]);
    expect(await pages("teams.history", limit)).toEqual([
      "c",
      "a",
      "b",
      "north",
      "south",
    ]);
  }
  // What the administrator did on the server is told by their name there.
  const { changes } = await carol.call("teams.history", {});
  expect(changes.at(-1)).toMatchObject({ by: { administrator: "operator" } });

  const { nextCursor } = await carol.call("teams.history", { limit: 1 });
  assert(nextCursor);
  const other = await carol.token(SETS_UP.capabilities);
  const invalid = refusal(400, "cursor-invalid");
  for (const [name, headers, pageCursor] of [
    ["teams.list", carol.headers, nextCursor],
    ["teams.history", other.headers, nextCursor],
    ["teams.history", carol.headers, `${nextCursor}x`],
  ] as const)
    expect(await carol.call(name, { pageCursor }, headers)).toEqual(invalid);
});

test("one person's tokens make so many writes an hour and no more", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  const other = await carol.token(SETS_UP.capabilities);
  const wish = (n: number) => ({
    teamId: "west",
    expectedTeamRevision: n,
    groups: ["guests"],
    hostIds: [],
  });
  const { expectedTeamRevision: __, ...first } = wish(0);
  expect((await carol.call("teams.create", first)).status).toBe(200);
  for (let n = 1; n < MAX_TEAM_WRITES_PER_HOUR; n += 1)
    expect(
      await carol.call(
        "teams.replace",
        wish(n),
        n % 2 ? other.headers : undefined,
      ),
    ).toMatchObject({ status: 200, team: { teamRevision: n + 1 } });
  for (const headers of [carol.headers, other.headers])
    expect(
      await carol.call(
        "teams.replace",
        wish(MAX_TEAM_WRITES_PER_HOUR),
        headers,
      ),
    ).toEqual(refusal(429, "rate-limited"));
  // The administrator on the server is not held up.
  await scene.setTeam("west", ["guests"], ["north"]);
  scratch.advance(HOUR);
  expect(
    (await carol.call("teams.replace", wish(MAX_TEAM_WRITES_PER_HOUR + 1)))
      .status,
  ).toBe(200);
});

test("a page that would be too large ends early, and no team is left out", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  const { hub } = scene;
  const hostIds = Array.from({ length: 200 }, (__, n) =>
    `${n}-`.padEnd(128, "x"),
  );
  const names = Array.from({ length: 60 }, (__, n) => `wide-${n + 10}`);
  const insert = `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body) VALUES `;
  const row = (teamId: string) =>
    `('directory','team','${teamId}',1,'${teamId}',1,'${JSON.stringify({
      version: 1,
      teamId,
      // Each letter takes three bytes, as the limit counts them.
      groups: ["組".repeat(256)],
      hostIds,
      status: "active",
      actor: "operator",
      revision: 1,
    })}')`;
  storeWork(hub, (db) => db.run(insert + names.map(row).join()));
  for (const [name, rowsOf] of [
    ["teams.list", ({ teams }: Answer) => teams],
    ["teams.history", ({ changes }: Answer) => changes],
  ] as const) {
    const first: Answer = await carol.call(name, {});
    expect(first).toMatchObject({ status: 200 });
    expect(rowsOf(first).length).toBeLessThan(60);
    const staysWithin = (page: Answer) =>
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(
        MAX_TEAMS_REPLY_BYTES,
      );
    staysWithin(first);
    const read = rowsOf(first).map(({ teamId }) => teamId);
    for (let next = first.nextCursor; next; ) {
      const page: Answer = await carol.call(name, { pageCursor: next });
      staysWithin(page);
      read.push(...rowsOf(page).map(({ teamId }) => teamId));
      next = page.nextCursor;
    }
    expect(read.toSorted()).toEqual(["north", "south", ...names]);
  }
});

test("a right that ends or a caller that leaves while a write waits stores nothing", async () => {
  using scratch = enrollmentScratch();
  const { scene, carol } = await opened(scratch);
  await using _ = scene;
  const { hub } = scene;
  const { changeTeam } = hub.hub;
  const wish = { teamId: "late", groups: ["guests"], hostIds: [] };
  /** The answer to a write that meets `end` when it is already let in. */
  const meets = async (
    end: () => unknown,
    send: () => Promise<unknown> = () => carol.call("teams.create", wish),
  ) => {
    const { promise: decided, resolve } = Promise.withResolvers<unknown>();
    hub.hub.changeTeam = async (request) => {
      await end();
      const made = await changeTeam(request);
      resolve(made);
      return made;
    };
    const answer = await send();
    expect(await decided).toMatchObject({ ok: false });
    expect(hub.hub.teamRows()).not.toContainEqual(
      expect.objectContaining({ teamId: "late" }),
    );
    return answer;
  };
  // The caller closes its connection. The Hub learns it a moment later.
  const leaves = new AbortController();
  await meets(
    async () => {
      leaves.abort();
      await Bun.sleep(100);
    },
    async () => {
      const [{ method, path }] = TEAM_ROUTES["teams.create"].endpoints;
      const sent = fetch(`${hub.listeners.feed.origin}${path}`, {
        method,
        headers: { "Content-Type": "application/json", ...carol.headers },
        body: JSON.stringify(
          frame("teams.create", { ...wish, idempotencyKey: "left" }),
        ),
        signal: leaves.signal,
      });
      await expect(sent).rejects.toThrow();
    },
  );
  expect(
    await meets(() =>
      hub.admin.allowViewer({ ...SETS_UP, capabilities: ["fleet.read"] }),
    ),
  ).toEqual(refusal(403, "grant-changed"));
});
