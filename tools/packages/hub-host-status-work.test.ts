// Scope: a host's status report changes the placement words of offered work,
// and a held Work feed shows the same row as a fresh Work read when the host's
// runner routes come and go. Repeated route reports and changes for another
// repository leave the pull's row alone.
import { expect, test } from "bun:test";
import type {
  ViewerBatchReply,
  ViewerRowUpdate,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { createTakeOver } from "../../packages/hub/src/program/take-over.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { openOffers, REPO } from "./hub-offers-fixture.ts";
import { baseAnswer, PULL } from "./hub-read-fixture.ts";
import { NUMBER, PULL_WORK, show } from "./hub-takeover-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";

const NO_RUNNER = "No agent is available for repair.";

const routes = (repair: readonly string[], other?: readonly string[]) => [
  { repo: REPO, pickup: [], repair, followup: [], review: [] },
  ...(other === undefined
    ? []
    : [
        {
          repo: "example-owner/other",
          pickup: [],
          repair: other,
          followup: [],
          review: [],
        },
      ]),
];

/** A Hub whose host holds an open repair offer for the taken-over pull (none
 * with `offer: false`), with the host's first report in, and what a viewer
 * reads of Work. */
async function offeredRound(
  on: Awaited<ReturnType<typeof openOffers>>,
  { offer = true, first = "openai" } = {},
) {
  const { hub, scratch, reads, source, host } = on;
  await on.join();
  expect((await hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  await hub.admin.allowViewer({
    ...terms,
    repositories: [REPO],
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  reads.answer("JigBase", () =>
    baseAnswer(undefined, {
      isTruncated: false,
      text: "dispatch: {allowed_providers: [openai]}",
    }),
  );
  show(reads, { check: "FAILURE" });
  await on.feed.poll(null, { takenOverPulls: true });
  expect(
    await createTakeOver({
      storage: hub.hub,
      clock: { wallMs: scratch.clock.now },
      source,
    })({ repo: REPO, number: String(NUMBER), actor: "operator" }),
  ).toMatchObject({ recorded: true });
  await reads.refresher.refresh(PULL);
  const enrollment = host.state.current();
  if (!enrollment) throw new Error("the host is not enrolled");
  if (offer)
    expect(
      await hub.hub.offerRound({
        hostId: enrollment.hostId,
        boot: enrollment.incarnation,
        grantRevision: enrollment.grantRevision,
        workId: PULL_WORK,
        offerId: "offer-round",
        lifetimeMs: 60_000,
      }),
    ).toMatchObject({ ok: true });

  const report = (
    seq: number,
    repair: readonly string[],
    {
      unplaced,
      other,
    }: {
      unplaced?: string | readonly string[];
      other?: readonly string[];
    } = {},
  ) =>
    signedBy(enrollment, hub.pin, scratch.clock, "/v1/status", {
      kind: "host.status",
      v: 1,
      id: `status-${seq}`,
      payload: {
        hostSampleSeq: seq,
        sampledAtMs: scratch.clock.now(),
        availableSlots: 3,
        activeAttempts: 0,
        degraded: false,
        runnerProviderRoutes: routes(repair, other),
        ...(unplaced === undefined
          ? {}
          : {
              unplacedWork: (typeof unplaced === "string"
                ? [unplaced]
                : unplaced
              ).map((reason) => ({ workId: PULL_WORK, reason })),
            }),
      },
    })();
  expect(await report(1, [first])).toMatchObject({ status: 200 });

  /** A report that names the repository once for each list of providers. */
  const sendRoutes = (seq: number, lists: readonly (readonly string[])[]) =>
    signedBy(enrollment, hub.pin, scratch.clock, "/v1/status", {
      kind: "host.status",
      v: 1,
      id: `status-${seq}`,
      payload: {
        hostSampleSeq: seq,
        sampledAtMs: scratch.clock.now(),
        availableSlots: 3,
        activeAttempts: 0,
        degraded: false,
        runnerProviderRoutes: lists.flatMap((repair) => routes(repair)),
      },
    })();

  const snapshot = async () => {
    const answer = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      asAlice,
      frame("viewer.snapshot", { views: ["work", "merge", "inbox"] }),
    );
    expect(answer.status).toBe(200);
    return answer.payload as unknown as ViewerSnapshotReply["payload"];
  };
  const changes = async (cursor: string, waitMs = 0) => {
    const answer = await ask(
      hub,
      "feed",
      "/feed/changes",
      asAlice,
      frame("viewer.changes", { cursor, waitMs }),
    );
    expect(answer.status).toBe(200);
    return answer.payload as unknown as ViewerBatchReply["payload"];
  };
  const rowIn = (rows: readonly ViewerRowUpdate[]) => {
    const row = rows.find(({ workId }) => workId === PULL_WORK);
    expect(row).toBeDefined();
    return row as ViewerRowUpdate;
  };

  /** A cursor after which only a new decision changes the row. A host's last
   * contact refreshes repair places in each read whose time span holds it, and
   * this Hub's clock stands still, so the clock moves on by a millisecond and
   * one read takes that refresh first. */
  const settled = async (cursor: string) => {
    scratch.advance(1);
    return (await changes(cursor)).cursor as string;
  };

  return { report, snapshot, changes, settled, rowIn, sendRoutes };
}

test("a held Work poll refreshes a repair place when a host's runner routes change", async () => {
  await using on = await openOffers();
  const { report, snapshot, changes, settled, rowIn } = await offeredRound(on);
  const before = await snapshot();
  expect(rowIn(before.rows).reason).toContain("Offered to a machine until");
  expect(rowIn(before.rows).reason).not.toContain(NO_RUNNER);

  // The last eligible repair route disappears: the host says why it places no
  // runner for the offered round.
  let held = changes(await settled(before.cursor), 2_000);
  expect(await report(2, ["anthropic"], { unplaced: NO_RUNNER })).toMatchObject(
    { status: 200 },
  );
  let batch = await held;
  const gone = rowIn(batch.updates);
  expect(gone.reason).toContain(NO_RUNNER);
  expect(gone).toEqual(rowIn((await snapshot()).rows));
  expect(batch.updates.map(({ workId }) => workId)).toContain(PULL_WORK);

  // The first eligible route appears again: the host takes that word back.
  held = changes(await settled(batch.cursor as string), 2_000);
  expect(await report(3, ["openai"], { other: [] })).toMatchObject({
    status: 200,
  });
  batch = await held;
  const back = rowIn(batch.updates);
  expect(back.reason).toContain("Offered to a machine until");
  expect(back.reason).not.toContain(NO_RUNNER);
  expect(back).toEqual(rowIn((await snapshot()).rows));

  // A repeated report and one that changes only another repository's route
  // leave the pull's row as it was.
  const quiet = await settled(batch.cursor as string);
  expect(await report(4, ["openai"], { other: [] })).toMatchObject({
    status: 200,
  });
  expect((await changes(quiet)).updates).toEqual([]);
  expect(await report(5, ["openai"], { other: ["anthropic"] })).toMatchObject({
    status: 200,
  });
  expect((await changes(quiet)).updates).toEqual([]);
  expect(rowIn((await snapshot()).rows)).toEqual(back);
});

test("Work is refreshed by the report it shows, also when the Hub's clock was set back", async () => {
  await using on = await openOffers();
  const { report, snapshot, changes, settled, rowIn } = await offeredRound(on);
  const first = await snapshot();
  // The clock goes back: the newer report of the process is the one shown,
  // though an older one carries a later time.
  on.scratch.advance(-10_000);
  let held = changes(await settled(first.cursor), 2_000);
  expect(await report(2, ["anthropic"], { unplaced: NO_RUNNER })).toMatchObject(
    { status: 200 },
  );
  let batch = await held;
  expect(rowIn(batch.updates).reason).toContain(NO_RUNNER);
  // The next report takes that word back, at a time before the first report's.
  on.scratch.advance(5_000);
  held = changes(await settled(batch.cursor as string), 2_000);
  expect(await report(3, ["openai"])).toMatchObject({ status: 200 });
  batch = await held;
  const back = rowIn(batch.updates);
  expect(back.reason).not.toContain(NO_RUNNER);
  expect(back).toEqual(rowIn((await snapshot()).rows));
});

test("Work shows a host's first word for a work it names twice, and so does the feed", async () => {
  await using on = await openOffers();
  const { report, snapshot, changes, settled, rowIn } = await offeredRound(on);
  const LATER = "Its runner is busy.";
  const first = await snapshot();
  let held = changes(await settled(first.cursor), 2_000);
  expect(
    await report(2, ["anthropic"], { unplaced: [NO_RUNNER, LATER] }),
  ).toMatchObject({ status: 200 });
  let batch = await held;
  expect(rowIn(batch.updates).reason).toContain(NO_RUNNER);
  // Only the first of the two words changes; the second stays.
  held = changes(await settled(batch.cursor as string), 2_000);
  expect(
    await report(3, ["anthropic"], { unplaced: ["No machine fits.", LATER] }),
  ).toMatchObject({ status: 200 });
  batch = await held;
  const now = rowIn(batch.updates);
  expect(now.reason).toContain("No machine fits.");
  expect(now).toEqual(rowIn((await snapshot()).rows));
});

test("a held Work poll refreshes a repair place when only a host's routes change", async () => {
  await using on = await openOffers();
  const { report, snapshot, changes, settled, rowIn } = await offeredRound(on, {
    offer: false,
    first: "anthropic",
  });
  const PLACE = "holds one of the repair places";
  const start = await snapshot();
  expect(rowIn(start.rows).reason).not.toContain(PLACE);
  let cursor = start.cursor;
  // No offer and no word of the host: its allowed route alone gives the pull a
  // repair place, and taking that route back takes the place away.
  for (const [seq, provider, holds] of [
    [2, "openai", true],
    [3, "anthropic", false],
  ] as const) {
    const held = changes(await settled(cursor), 2_000);
    expect(await report(seq, [provider])).toMatchObject({ status: 200 });
    const batch = await held;
    const row = rowIn(batch.updates);
    expect(row.reason?.includes(PLACE)).toBe(holds);
    expect(row).toEqual(rowIn((await snapshot()).rows));
    cursor = batch.cursor as string;
  }
});

test("a repository's first route decides its repair place, also when a host names it twice", async () => {
  await using on = await openOffers();
  const { snapshot, changes, settled, rowIn, sendRoutes } = await offeredRound(
    on,
    { offer: false, first: "anthropic" },
  );
  // The first route is not allowed, so the second one gives no place.
  expect(await sendRoutes(2, [["anthropic"], ["openai"]])).toMatchObject({
    status: 200,
  });
  const start = await snapshot();
  expect(rowIn(start.rows).reason).not.toContain(
    "holds one of the repair places",
  );
  // Only the first of the two routes changes, to an allowed provider.
  const held = changes(await settled(start.cursor), 2_000);
  expect(await sendRoutes(3, [["openai"], ["openai"]])).toMatchObject({
    status: 200,
  });
  const row = rowIn((await held).updates);
  expect(row.reason).toContain("holds one of the repair places");
  expect(row).toEqual(rowIn((await snapshot()).rows));
});
