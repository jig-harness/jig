import { expect, test } from "bun:test";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";

test("the Hub pages named hosts, keeps an unreported host distinct from zero, and filters by fleet grant", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "capacity-test");
  const reported = await openHost(scratch, hub).join({
    ...request,
    label: "Workshop",
  });
  const unreported = await openHost(scratch, hub, "second").join({
    ...request,
    label: "192.0.2.1",
  });
  const send = signedBy(
    reported,
    hub.pin,
    scratch.clock,
    "/v1/status",
    frame("host.status", {
      hostSampleSeq: 1,
      sampledAtMs: scratch.clock.now(),
      totalSlots: 4,
      availableSlots: 4,
      activeAttempts: 0,
      degraded: false,
    }),
  );
  expect((await send()).status).toBe(200);

  const read = (payload: object) =>
    ask(
      hub,
      "feed",
      "/feed/fleet/hosts",
      asAlice,
      frame("host.capacity", payload),
    );
  const allow = (fleetScope: "all" | "none") =>
    hub.admin.allowViewer({
      ...terms,
      capabilities: ["work.read", "health.read"],
      fleetScope,
    });
  await allow("all");
  const first = await read({ limit: 1 });
  expect(first).toMatchObject({
    status: 200,
    payload: { page: { hasMore: true } },
  });
  const second = await read({
    limit: 1,
    pageCursor: first.payload.page.nextCursor,
  });
  expect(second).toMatchObject({
    status: 200,
    payload: { page: { hasMore: false } },
  });
  const snapshot = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    asAlice,
    frame("viewer.snapshot", { views: ["health"] }),
  );
  const items = [first.payload, second.payload].flatMap(
    (page) => (page as unknown as { items: unknown[] }).items,
  );
  expect(items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        hostId: reported.hostId,
        displayName: "Workshop",
        usedSlots: 0,
        availableSlots: 4,
        totalSlots: 4,
      }),
      expect.objectContaining({
        hostId: unreported.hostId,
        displayName: `Host ${unreported.hostId.slice(0, 8)}`,
        usedSlots: null,
        availableSlots: null,
        totalSlots: null,
      }),
    ]),
  );
  expect(snapshot).toMatchObject({
    status: 200,
    payload: { health: { hosts: items } },
  });

  await hub.admin.renameHost(reported.hostId, "Workshop North");
  scratch.advance(121_000);
  expect(await read({})).toMatchObject({
    status: 200,
    payload: {
      items: expect.arrayContaining([
        expect.objectContaining({
          hostId: reported.hostId,
          displayName: "Workshop North",
          status: "offline",
          usedSlots: 0,
        }),
      ]),
    },
  });
  const cursor = (snapshot.payload as unknown as { cursor: string }).cursor;
  const changed = await ask(
    hub,
    "feed",
    "/feed/changes",
    asAlice,
    frame("viewer.changes", { cursor, waitMs: 0 }),
  );
  expect(changed).toMatchObject({
    status: 200,
    payload: {
      healthDelta: {
        hosts: expect.arrayContaining([
          expect.objectContaining({
            hostId: reported.hostId,
            displayName: "Workshop North",
            status: "offline",
          }),
        ]),
      },
    },
  });

  await allow("none");
  expect(await read({})).toMatchObject({ status: 200, payload: { items: [] } });
  expect(
    (await read({ pageCursor: first.payload.page.nextCursor })).status,
  ).toBe(403);
});
