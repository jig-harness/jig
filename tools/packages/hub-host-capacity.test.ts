import { expect, test } from "bun:test";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { feedOf } from "./hub-offers-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import { openWork, storeWork } from "./hub-work-fixture.ts";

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
        displayName: expect.stringMatching(/^host-[a-z0-9]{4}$/),
        usedSlots: null,
        availableSlots: null,
        totalSlots: null,
      }),
    ]),
  );
  expect(snapshot).toMatchObject({
    status: 200,
    payload: { health: { activeHosts: 1, hosts: items } },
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
        activeHosts: 0,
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

test("fleet access names no repository outside the viewer's own", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { hostId, incarnation } = await openHost(scratch, hub).join();
  storeWork(hub, (db) => {
    const lease = db.query(
      "INSERT INTO owner_lease(p,repo,generation,lease_id,host_id,boot,grant_rev,expires_ms) VALUES ('work',?,1,?,?,?,1,?)",
    );
    for (const repo of ["sample/widgets", "sample/secrets"])
      lease.run(repo, repo, hostId, incarnation, scratch.clock.now() + 60_000);
  });
  const allow = (repositories: readonly string[]) =>
    hub.admin.allowViewer({
      ...terms,
      repositories,
      capabilities: ["work.read", "health.read"],
      fleetScope: "all",
    });
  const read = async () =>
    JSON.stringify([
      (
        await ask(
          hub,
          "feed",
          "/feed/fleet/hosts",
          asAlice,
          frame("host.capacity", {}),
        )
      ).payload,
      (
        await ask(
          hub,
          "feed",
          "/feed/snapshot",
          asAlice,
          frame("viewer.snapshot", { views: ["health", "work"] }),
        )
      ).payload,
    ]);

  await allow(["sample/widgets", "sample/secrets"]);
  expect(await read()).toContain("sample/secrets");
  await allow(["sample/widgets"]);
  const narrowed = await read();
  expect(narrowed).toContain("sample/widgets");
  expect(narrowed).not.toContain("sample/secrets");
});

/** One host that reported once, and a reader of the whole fleet. */
async function reportedOnce(
  scratch: ReturnType<typeof enrollmentScratch>,
  hub: Awaited<ReturnType<typeof openHub>>,
) {
  const host = openHost(scratch, hub);
  const enrollment = await host.join();
  const report = signedBy(
    enrollment,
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
  expect((await report()).status).toBe(200);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  return {
    host,
    read: () =>
      ask(
        hub,
        "feed",
        "/feed/fleet/hosts",
        asAlice,
        frame("host.capacity", {}),
      ),
  };
}

test("a host that reports only changes stays online while it asks for its feed", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "older-host");
  const { host, read } = await reportedOnce(scratch, hub);
  scratch.advance(600_000);
  await feedOf(host, hub, scratch).poll(null);
  expect(await read()).toMatchObject({
    payload: { items: [{ status: "online", availableSlots: 4 }] },
  });
  scratch.advance(121_000);
  expect(await read()).toMatchObject({
    payload: { items: [{ status: "offline" }] },
  });
});

test("a Hub that restarts gives its hosts time to call again before it calls them silent", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "restarted");
  const { read } = await reportedOnce(scratch, hub);
  // Down for ten minutes: the host's last report is old when the Hub is back.
  await hub.restart(Number(new URL(hub.pin.hubUrl).port), undefined, () =>
    scratch.advance(600_000),
  );
  expect(await read()).toMatchObject({
    payload: { items: [{ status: "online" }] },
  });
  scratch.advance(121_000);
  const silent = await read();
  expect(silent).toMatchObject({
    payload: { items: [{ status: "offline" }] },
  });
  const [entry] = (
    silent.payload as unknown as { items: { lastSeenAtMs: number }[] }
  ).items;
  expect(entry?.lastSeenAtMs).toBeLessThan(scratch.clock.now() - 700_000);
});

test("fleet viewers opt in to capacity reasons while older viewers keep their reply shape", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "capacity-reasons");
  const host = await openHost(scratch, hub).join();
  expect(
    (
      await signedBy(
        host,
        hub.pin,
        scratch.clock,
        "/v1/status",
        frame("host.status", {
          hostSampleSeq: 1,
          sampledAtMs: scratch.clock.now(),
          totalSlots: 3,
          usableSlots: 1,
          availableSlots: 1,
          activeAttempts: 0,
          degraded: true,
          limitedBy: "accounts",
        }),
      )()
    ).status,
  ).toBe(200);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  const read = (headers: Record<string, string>) =>
    ask(hub, "feed", "/feed/fleet/hosts", headers, frame("host.capacity", {}));
  const modern = { ...asAlice, "x-jig-host-capacity-reason": "1" };
  expect(await read(modern)).toMatchObject({
    payload: { items: [{ limitedBy: "accounts" }] },
  });
  expect(await read(asAlice)).toMatchObject({
    payload: {
      items: [expect.not.objectContaining({ limitedBy: expect.anything() })],
    },
  });
  expect(
    await ask(
      hub,
      "feed",
      "/feed/snapshot",
      modern,
      frame("viewer.snapshot", { views: ["health"] }),
    ),
  ).toMatchObject({
    payload: { health: { hosts: [{ limitedBy: "accounts" }] } },
  });
});

test("a host's last day is in Health and in its capacity, and is read once a minute", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "capacity-day");
  const host = await openHost(scratch, hub).join(request);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  const status = async (hostSampleSeq: number, availableSlots: number) => {
    const send = signedBy(
      host,
      hub.pin,
      scratch.clock,
      "/v1/status",
      frame("host.status", {
        hostSampleSeq,
        sampledAtMs: scratch.clock.now(),
        totalSlots: 4,
        availableSlots,
        activeAttempts: 4 - availableSlots,
        degraded: false,
      }),
    );
    expect((await send()).status).toBe(200);
  };
  const lastDay = async () => {
    const [snapshot, capacity] = await Promise.all([
      ask(
        hub,
        "feed",
        "/feed/snapshot",
        asAlice,
        frame("viewer.snapshot", { views: ["health"] }),
      ),
      ask(
        hub,
        "feed",
        "/feed/fleet/hosts",
        asAlice,
        frame("host.capacity", {}),
      ),
    ]);
    type Hosts = { metrics24h?: { slotUtilizationPct: number } }[];
    const { health } = snapshot.payload as unknown as {
      health: { hosts: Hosts };
    };
    const { items } = capacity.payload as unknown as { items: Hosts };
    expect(items).toEqual(health.hosts);
    return items[0]?.metrics24h;
  };
  await status(1, 2);
  // One sample says nothing of a length of time.
  expect(await lastDay()).toBeUndefined();
  scratch.advance(60_000);
  await status(2, 4);
  expect(await lastDay()).toEqual({
    completedAttempts: 0,
    failedAttempts: 0,
    abortedAttempts: 0,
    medianAttemptDurationMs: 0,
    slotUtilizationPct: 50,
    tokenSummary: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  } as never);
  scratch.advance(30_000);
  await status(3, 4);
  expect((await lastDay())?.slotUtilizationPct).toBe(50);
  scratch.advance(30_000);
  expect((await lastDay())?.slotUtilizationPct).toBeCloseTo(100 / 3);

  // How busy the host was tells of work that this viewer may not see. No
  // command grants this scope yet, but the protocol has it.
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    fleetScope: "owned" as "all",
  });
  const listed = await ask(
    hub,
    "feed",
    "/feed/fleet/hosts",
    asAlice,
    frame("host.capacity", {}),
  );
  expect(listed).toMatchObject({
    payload: { items: [{ hostId: host.hostId, usedSlots: 0 }] },
  });
  expect(
    (listed.payload as unknown as { items: object[] }).items[0],
  ).not.toHaveProperty("metrics24h");
});
