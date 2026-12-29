// Scope: each person's choice of repositories in storage, alike on SQLite and
// PostgreSQL: one row for each person, the revision, what a save refuses, a
// restart, and a row that this release can't read.
import { expect, test } from "bun:test";
import type { WorkingSetEntry } from "../../packages/hub/src/storage/viewer-working-set.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const ALICE = "front:alice@example.test";
const BOB = "front:bob@example.test";
const APP = { repoId: "sample/app", repositoryId: "r-app" };
const DOCS = { repoId: "sample/docs" };
type Hub = Awaited<ReturnType<typeof open>>;

const save = (
  hub: Hub,
  principalId: string,
  expectedRevision: number,
  entries: readonly WorkingSetEntry[] | null,
  verify = () => true,
) =>
  hub.setViewerWorkingSet({ principalId, entries, expectedRevision, verify });

test("a choice is one row for each person and outlives a restart", async () => {
  using f = recoveryFixture();
  const rows = () =>
    f.db
      .query(
        "SELECT entity,revision FROM event_record WHERE family='viewer-working-set' ORDER BY entity",
      )
      .all();
  let fence: Hub["fence"];
  {
    using hub = await open(f);
    fence = hub.fence;
    expect(hub.viewerWorkingSet(ALICE)).toEqual({ revision: 0, entries: null });
    const saved = await save(hub, ALICE, 0, [APP, DOCS]);
    expect(saved).toMatchObject({ ok: true, changed: true, revision: 1 });
    // The same choice again writes nothing.
    const same = await save(hub, ALICE, 1, [APP, DOCS]);
    expect(same).toMatchObject({ ok: true, changed: false, revision: 1 });
    expect(await save(hub, ALICE, 0, null)).toMatchObject({
      ok: false,
      code: "stale-revision",
    });
    expect(await save(hub, ALICE, 1, null, () => false)).toMatchObject({
      ok: false,
      code: "grant-unavailable",
    });
    expect(hub.viewerWorkingSet(ALICE).entries).toEqual([APP, DOCS]);
    // Nothing chosen is a choice too, and not the same as everything.
    expect((await save(hub, ALICE, 1, [])).ok).toBe(true);
    expect(hub.viewerWorkingSet(ALICE)).toEqual({ revision: 2, entries: [] });
    expect((await save(hub, ALICE, 2, null)).ok).toBe(true);
    expect((await save(hub, BOB, 0, [DOCS])).ok).toBe(true);
    // However often a person chooses, only the last choice is kept.
    expect(rows()).toEqual([
      { entity: ALICE, revision: 3 },
      { entity: BOB, revision: 1 },
    ]);
  }
  using hub = await open(f, { expectedFence: fence });
  expect(hub.viewerWorkingSet(ALICE)).toEqual({ revision: 3, entries: null });
  expect(hub.viewerWorkingSet(BOB)).toEqual({ revision: 1, entries: [DOCS] });
  expect(await save(hub, BOB, 1, [APP])).toMatchObject({ revision: 2 });
  expect(rows()).toHaveLength(2);
});

test.each([
  [
    "a later release wrote",
    '{"entries":[{"repoId":"sample/app"}],"version":2}',
  ],
  ["is cut", '{"entries":[{"repoId":"sam'],
  ["is no object", "null"],
  ["has no list", '{"entries":"sample/app","version":1}'],
  ["names no repository", '{"entries":[null,{"repoId":7}],"version":1}'],
])(
  "a row that %s counts as all, and the next save replaces it",
  async (_, body) => {
    using f = recoveryFixture();
    using hub = await open(f);
    expect((await save(hub, ALICE, 0, [APP])).ok).toBe(true);
    expect((await save(hub, BOB, 0, [DOCS])).ok).toBe(true);
    f.db
      .query(
        "UPDATE event_record SET body=? WHERE family='viewer-working-set' AND entity=?",
      )
      .run(body, ALICE);
    expect(hub.viewerWorkingSet(ALICE)).toEqual({ revision: 1, entries: null });
    expect(hub.viewerWorkingSet(BOB).entries).toEqual([DOCS]);
    // It keeps nobody else from their work either.
    expect((await hub.damagedViewerRows(() => Promise.resolve())).size).toBe(0);
    expect(await save(hub, ALICE, 1, [DOCS])).toMatchObject({ revision: 2 });
    expect(hub.viewerWorkingSet(ALICE)).toEqual({
      revision: 2,
      entries: [DOCS],
    });
  },
);
