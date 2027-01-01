// Scope: whose review a pull request asks for, when a person has a login of
// their own at each repository owner: a whole Hub and the dashboard's client,
// for each owner, login, bearer of the login and forge, and while rights and
// logins change under an open page.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type { WorkIdentities } from "../../packages/hub/src/core/viewer/ports.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import {
  enrollmentScratch,
  openHub,
  type Scratch,
  type TestHub,
} from "../packages/hub-enrollment-fixture.ts";
import { openReviews, type Reviews } from "../packages/hub-review-page.ts";
import {
  asAlice,
  bearer,
  hello,
  terms,
} from "../packages/hub-viewer-requests.ts";
import { cliToken, FORGE, keepPull } from "../packages/hub-work-fixture.ts";

const OTHER_FORGE = "forge.example";
const bound = (source: string, repositoryId: string, repoId: string) => ({
  source,
  repositoryId,
  repoId,
  partition: repoPartition(source, repositoryId),
  // As the Hub's program binds a repository of another forge.
  ...(source === FORGE
    ? {}
    : { workPartition: repoPartition(source, repositoryId) }),
});
const REPOSITORIES = {
  sample: bound(FORGE, "1001", "sample/widgets"),
  other: bound(FORGE, "2001", "other/widgets"),
  mirror: bound(OTHER_FORGE, "4001", "sample/mirror"),
  /** Nobody gives Alice this one, and a review there names her login. */
  vault: bound(FORGE, "3001", "hidden/vault"),
} as const;
type Name = keyof typeof REPOSITORIES;
const NAMES = Object.keys(REPOSITORIES) as Name[];

/** Whom each pull request asks. Which of them is Alice depends on the owner. */
const ASKED = {
  1: ["ALICE-A"],
  2: ["alice-b"],
  3: ["stranger"],
  4: ["sample/alice-a"],
  5: [],
} as const;

const idOf = (name: Name, prNumber: number) =>
  `pull:${REPOSITORIES[name].source}:${REPOSITORIES[name].repositoryId}:${prNumber}`;

interface Pull {
  readonly name: Name;
  readonly prNumber: number;
  readonly asked: readonly string[];
  readonly isDraft?: boolean;
  readonly conflict?: boolean;
}

const keep = (hub: TestHub, atMs: number, pull: Pull) => {
  const { source, repositoryId, repoId } = REPOSITORIES[pull.name];
  return keepPull(hub, atMs, undefined, {
    repository: { repositoryId, repoId },
    facts: {
      sourceInstanceId: source,
      prNumber: pull.prNumber,
      title: `Change ${pull.prNumber}`,
      author: "somebody",
      requestedReviewers: [...pull.asked],
      isDraft: pull.isDraft ?? false,
      mergeableState: pull.conflict ? "dirty" : "clean",
    },
  });
};

async function openOwners(scratch: Scratch) {
  const hub = await openHub(scratch, "hub", {
    repositories: Object.values(REPOSITORIES).map(
      ({ source: _source, partition: _partition, ...repository }) => repository,
    ),
  });
  for (const { partition } of Object.values(REPOSITORIES))
    assert((await hub.hub.addPartition(partition)).ok);
  return hub;
}

interface Grant {
  readonly reads: readonly Name[];
  readonly forgeLogin?: string;
  readonly forgeLogins?: Readonly<Record<string, string>>;
  readonly stated?: WorkIdentities;
}

async function allow(hub: TestHub, { reads, stated, ...logins }: Grant) {
  const { grantRevision } = await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read"],
    repositories: reads.map((name) => REPOSITORIES[name].repoId),
    ...logins,
    ...(stated ? { workIdentities: stated } : {}),
  });
  return grantRevision;
}

const at = (source: string, id: string) => ({ source, id });
const A = "alice-a";
const B = "alice-b";
const each = { sample: A, other: B };

/** Grant, the reviews that are Alice's, and whether the Hub cannot tell her
 * login for one of the repositories. */
const table: readonly (readonly [string, Grant, readonly string[], boolean])[] =
  [
    [
      "one owner, a stated login",
      { reads: ["sample"], stated: [at(FORGE, A)] },
      [idOf("sample", 1)],
      false,
    ],
    [
      "one owner, a recorded login",
      { reads: ["sample"], forgeLogin: A },
      [idOf("sample", 1)],
      false,
    ],
    [
      "two owners, one login for all",
      { reads: ["sample", "other"], forgeLogin: A },
      [idOf("sample", 1), idOf("other", 1)],
      false,
    ],
    [
      "two owners, the same login at each",
      { reads: ["sample", "other"], forgeLogins: { sample: A, other: A } },
      [idOf("sample", 1), idOf("other", 1)],
      false,
    ],
    [
      "two owners, a login at each",
      { reads: ["sample", "other"], forgeLogins: each },
      [idOf("sample", 1), idOf("other", 2)],
      false,
    ],
    [
      "the logins the other way round",
      { reads: ["sample", "other"], forgeLogins: { sample: B, other: A } },
      [idOf("sample", 2), idOf("other", 1)],
      false,
    ],
    [
      "other capitals",
      {
        reads: ["sample", "other"],
        forgeLogins: { sample: "Alice-A", other: "ALICE-B" },
      },
      [idOf("sample", 1), idOf("other", 2)],
      false,
    ],
    [
      "an owner without a login",
      { reads: ["sample", "other"], forgeLogins: { sample: A } },
      [idOf("sample", 1)],
      true,
    ],
    [
      "only the second owner",
      { reads: ["other"], forgeLogins: { other: B } },
      [idOf("other", 2)],
      false,
    ],
    [
      "two owners, a stated login of no owner",
      { reads: ["sample", "other"], stated: [at(FORGE, A)] },
      [],
      true,
    ],
    [
      "one owner, two stated logins",
      { reads: ["sample"], stated: [at(FORGE, A), at(FORGE, B)] },
      [],
      true,
    ],
    ["one owner, no login", { reads: ["sample"] }, [], true],
    [
      "a stated login beside the recorded ones",
      { reads: ["sample", "other"], forgeLogins: each, stated: [at(FORGE, A)] },
      [idOf("sample", 1), idOf("other", 2)],
      false,
    ],
    [
      "a second forge without a login",
      { reads: ["sample", "mirror"], forgeLogin: A },
      [idOf("sample", 1)],
      true,
    ],
    [
      "one owner at two forges, a login at each",
      {
        reads: ["sample", "mirror"],
        forgeLogin: A,
        stated: [at(OTHER_FORGE, B)],
      },
      [idOf("sample", 1), idOf("mirror", 2)],
      false,
    ],
    [
      "two owners and two forges",
      {
        reads: ["sample", "other", "mirror"],
        forgeLogins: each,
        stated: [at(OTHER_FORGE, B)],
      },
      [idOf("sample", 1), idOf("other", 2)],
      true,
    ],
    [
      "the login of one forge at the other",
      { reads: ["mirror"], stated: [at(FORGE, A)] },
      [],
      true,
    ],
  ];

test("a review is the person's only under their login for its owner and forge", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openOwners(scratch);
  const now = scratch.clock.now();
  for (const name of NAMES)
    for (const [prNumber, asked] of Object.entries(ASKED))
      await keep(hub, now, { name, prNumber: Number(prNumber), asked });
  for (const [what, grant, mine, unknownLogin] of table) {
    const revision = await allow(hub, grant);
    const wanted = { listed: [...mine].sort(), unknownLogin };
    await using page = await openReviews(hub, scratch);
    expect([what, await page.settled(revision, wanted)]).toEqual([
      what,
      wanted,
    ]);
    // The page is told of its own logins and the owners it may read, no more.
    const { reviewLogins, repositories = [] } =
      page.viewer.state.authority ?? {};
    const own = JSON.stringify(grant).toLowerCase();
    const owners = repositories.map((repo) => repo.split("/")[0]);
    for (const { id, owners: told } of reviewLogins ?? []) {
      expect(own).toContain(id);
      expect(owners).toEqual(expect.arrayContaining([...told]));
    }
    expect(JSON.stringify(page.viewer.state.authority)).not.toContain("hidden");
  }
}, 60_000);

test("a page that does not ask is told what it was told before", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openOwners(scratch);
  await allow(hub, { reads: ["sample", "other"], forgeLogins: each });
  const older = {
    ...asAlice,
    "x-jig-active-work": "1",
    "x-jig-work-identity": "1",
  };
  const asks = { ...older, "x-jig-review-logins": "1" };
  const before = await hello(hub, older);
  expect(before.payload).toMatchObject({
    workIdentities: expect.arrayContaining([at(FORGE, A), at(FORGE, B)]),
  });
  expect(before.payload).not.toHaveProperty("reviewLogins");
  expect((await hello(hub, asks)).payload).toMatchObject({
    reviewLogins: [
      { source: FORGE, id: B, owners: ["other"] },
      { source: FORGE, id: A, owners: ["sample"] },
    ],
  });
  // Only the page of a person asks. A token learns nothing by the header.
  const token = await hello(
    hub,
    { ...bearer(await cliToken(hub)), "x-jig-review-logins": "1" },
    "cli",
  );
  expect(token.status).toBe(200);
  expect(token.payload).not.toHaveProperty("reviewLogins");
});

/** Numbers that a seed repeats. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) / 2 ** 24;
  };
  return {
    chance: (share: number) => next() < share,
    pick: <T>(all: readonly T[]): T => {
      const one = all[Math.floor(next() * all.length)];
      assert(one !== undefined);
      return one;
    },
  };
}

/** What Alice should see, worked out from the grant alone. */
function expected(grant: Grant, pulls: Iterable<Pull>): Reviews {
  const owners = new Set(
    grant.reads.map((name) => REPOSITORIES[name].repoId.split("/")[0]),
  );
  const loginAt = (name: Name) => {
    const { source, repoId } = REPOSITORIES[name];
    if (source === FORGE) {
      if (grant.forgeLogin) return grant.forgeLogin;
      if (grant.forgeLogins)
        return grant.forgeLogins[repoId.split("/")[0] ?? ""];
    }
    const stated = (grant.stated ?? []).filter((one) => one.source === source);
    return owners.size === 1 && stated.length === 1 ? stated[0]?.id : undefined;
  };
  const recorded = [
    ...(grant.forgeLogin ? [grant.forgeLogin] : []),
    ...Object.values(grant.forgeLogins ?? {}),
  ];
  const accounts = [
    ...(grant.stated ?? []),
    ...(grant.reads.some((name) => REPOSITORIES[name].source === FORGE)
      ? recorded.map((id) => at(FORGE, id))
      : []),
  ];
  const listed: string[] = [];
  let unknownLogin = false;
  for (const { name, prNumber, asked, isDraft, conflict } of pulls) {
    if (!grant.reads.includes(name) || isDraft) continue;
    const people = asked
      .filter((one) => !one.includes("/"))
      .map((one) => one.toLowerCase());
    const login = loginAt(name)?.toLowerCase();
    if (login !== undefined) {
      if (people.includes(login)) listed.push(idOf(name, prNumber));
      continue;
    }
    // Of the conflicts, the live list has those that ask one of her logins, and
    // all of them for somebody the Hub knows no login of.
    const { source } = REPOSITORIES[name];
    const known = accounts.filter((one) => one.source === source);
    if (
      people.length &&
      (!conflict ||
        !accounts.length ||
        known.some(({ id }) => people.includes(id.toLowerCase())))
    )
      unknownLogin = true;
  }
  return { listed: listed.sort(), unknownLogin };
}

const LOGINS = [A, "Alice-B", "stranger"] as const;

function randomGrant({ chance, pick }: ReturnType<typeof random>): Grant {
  const some = (["sample", "other", "mirror"] as const).filter(() =>
    chance(0.6),
  );
  const reads = some.length ? some : (["sample"] as const);
  const owners = [
    ...new Set(
      reads.map((name) => REPOSITORIES[name].repoId.split("/")[0] ?? ""),
    ),
  ];
  const stated = [FORGE, OTHER_FORGE]
    .filter(() => chance(0.4))
    .map((source) => at(source, pick(LOGINS)));
  const kind = pick(["each", "each", "one", "none"] as const);
  return {
    reads,
    ...(stated.length ? { stated } : {}),
    ...(kind === "one" ? { forgeLogin: pick(LOGINS) } : {}),
    ...(kind === "each"
      ? {
          forgeLogins: Object.fromEntries(
            owners.filter(() => chance(0.8)).map((one) => [one, pick(LOGINS)]),
          ),
        }
      : {}),
  };
}

const SEEDS = (process.env.JIG_REVIEW_LOGIN_SEEDS ?? "5816")
  .split(",")
  .map(Number);
const STEPS = Number(process.env.JIG_REVIEW_LOGIN_STEPS ?? 12);

test.each(SEEDS)(
  "an open page follows rights, logins and reviews, and never shows a stranger's (history %d)",
  async (seed) => {
    using scratch = enrollmentScratch();
    await using hub = await openOwners(scratch);
    const draw = random(seed);
    const pulls = new Map<string, Pull>();
    const change = async () => {
      const asked = [A, B, "stranger", "sample/alice-a"].filter(() =>
        draw.chance(0.35),
      );
      const pull = {
        name: draw.pick(NAMES),
        prNumber: draw.pick([1, 2, 3]),
        asked,
        isDraft: draw.chance(0.15),
        conflict: draw.chance(0.3),
      };
      scratch.advance(1000);
      await keep(hub, scratch.clock.now(), pull);
      pulls.set(idOf(pull.name, pull.prNumber), pull);
    };
    for (let i = 0; i < 12; i += 1) await change();
    let grant = randomGrant(draw);
    let revision = await allow(hub, grant);
    await using page = await openReviews(hub, scratch);
    let before = expected(grant, pulls.values());
    expect(await page.settled(revision, before)).toMatchObject({
      listed: before.listed,
    });
    page.painted();
    for (let step = 0; step < STEPS; step += 1) {
      if (draw.chance(0.6)) {
        grant = randomGrant(draw);
        revision = await allow(hub, grant);
      } else await change();
      const wanted = expected(grant, pulls.values());
      const now = await page.settled(revision, wanted);
      expect([step, grant, now]).toEqual([step, grant, wanted]);
      // Nothing was painted that was hers neither before nor after.
      const hers = new Set([...before.listed, ...wanted.listed]);
      expect(
        page
          .painted()
          .flatMap(({ listed }) => listed.filter((id) => !hers.has(id))),
      ).toEqual([]);
      before = wanted;
    }
  },
  120_000,
);
