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

test("a held Work poll refreshes a repair place when a host's runner routes change", async () => {
  await using on = await openOffers();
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
    { unplaced, other }: { unplaced?: string; other?: readonly string[] } = {},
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
          : { unplacedWork: [{ workId: PULL_WORK, reason: unplaced }] }),
      },
    })();
  expect(await report(1, ["openai"])).toMatchObject({ status: 200 });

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

  const before = await snapshot();
  expect(rowIn(before.rows).reason).toContain("Offered to a machine until");
  expect(rowIn(before.rows).reason).not.toContain(NO_RUNNER);

  // The last eligible repair route disappears: the host says why it places no
  // runner for the offered round.
  let held = changes(before.cursor, 2_000);
  expect(await report(2, ["anthropic"], { unplaced: NO_RUNNER })).toMatchObject(
    { status: 200 },
  );
  let batch = await held;
  const gone = rowIn(batch.updates);
  expect(gone.reason).toContain(NO_RUNNER);
  expect(gone).toEqual(rowIn((await snapshot()).rows));
  expect(batch.updates.map(({ workId }) => workId)).toContain(PULL_WORK);

  // The first eligible route appears again: the host takes that word back.
  held = changes(batch.cursor as string, 2_000);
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
  expect(await report(4, ["openai"], { other: [] })).toMatchObject({
    status: 200,
  });
  expect((await changes(batch.cursor as string)).updates).toEqual([]);
  expect(await report(5, ["openai"], { other: ["anthropic"] })).toMatchObject({
    status: 200,
  });
  expect((await changes(batch.cursor as string)).updates).toEqual([]);
  expect(rowIn((await snapshot()).rows)).toEqual(back);
});
