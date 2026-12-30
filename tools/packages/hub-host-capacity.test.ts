import { expect, test } from "bun:test";
import { joined } from "../../packages/hub/src/core/viewer/access.ts";
import {
  createHostCapacity,
  type FleetOptions,
} from "../../packages/hub/src/adapters/viewer/host-capacity.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { hostCapacityFields } from "../../packages/hub/src/server/reply.ts";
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
  const retryAtMs = scratch.clock.now() + 300_000;
  const hostClockOffsetMs = -600_000;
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
      sampledAtMs: scratch.clock.now() + hostClockOffsetMs,
      totalSlots: 4,
      availableSlots: 4,
      activeAttempts: 0,
      degraded: true,
      runnerToolHolds: [
        {
          scope: "selected",
          name: "codex",
          retryAtMs: retryAtMs + hostClockOffsetMs,
        },
      ],
    }),
  );
  expect((await send()).status).toBe(200);

  // Only a report of the host's present process counts.
  const { hostId, incarnation: boot } = reported;
  expect(hub.hub.hostReportedAt({ hostId, boot })).toBe(scratch.clock.now());
  for (const host of [
    { hostId, boot: "f".repeat(32) },
    { hostId: unreported.hostId, boot: unreported.incarnation },
  ])
    expect(hub.hub.hostReportedAt(host)).toBeUndefined();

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
        status: "degraded",
        circuitBreakerStates: [
          {
            dependency: "selected-tool:codex",
            state: "open",
            opensUntilAtMs: retryAtMs,
          },
        ],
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

test("Health counts every host of a large fleet, and builds a row only for those it lists", () => {
  const STALE_MS = 120_000;
  let nowMs = 1_000_000;
  const hostIds = Array.from({ length: 206 }, (_, index) =>
    index.toString(16).padStart(32, "0"),
  );
  // Those past the list, by what makes each one count or not.
  const [first, edge, silent, asked, revoked, unreported] = hostIds.slice(200);
  const seen = new Map<string | undefined, number | undefined>([
    [edge, nowMs + 1],
    [silent, nowMs],
    [asked, 1],
    [unreported, undefined],
  ]);
  const rows: string[] = [];
  const days: string[] = [];
  const reportedAt = (hostId: string) =>
    seen.has(hostId) ? seen.get(hostId) : nowMs;
  const storage = {
    enrollments: () =>
      hostIds.map((hostId) => ({
        hostId,
        hostKind: "shared",
        boot: "boot",
        label: "Host",
        totalSlots: 1,
        status: hostId === revoked ? "revoked" : "active",
      })),
    quarantine: () => ({ active: false }),
    feedAskedAt: (hostId: string) => (hostId === asked ? nowMs : undefined),
    hostReportedAt: ({ hostId }: { hostId: string }) => reportedAt(hostId),
    hostCapacityFacts: (hostId: string) => {
      rows.push(hostId);
      const report = { totalSlots: 1, availableSlots: 1, activeAttempts: 0 };
      return {
        sample: { report, seen: reportedAt(hostId), boot: "boot" },
        payerBarred: new Map(),
        attempts: [],
        effects: [],
        ownerLeaseRepos: [],
      };
    },
    hostMetrics24h: (_: unknown, hostId: string) => {
      days.push(hostId);
      return { ok: false };
    },
  } as unknown as FleetOptions["storage"];
  const fleet = createHostCapacity({
    storage,
    repositories: [],
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 0,
    now: () => nowMs,
  });
  // The start of the Hub no longer counts as contact.
  nowMs += STALE_MS + 1;
  const { activeHosts, hosts } = fleet.summary({
    principalId: "viewer",
    grantRevision: 1,
    repositories: [],
    capabilities: ["health.read"],
    fleetScope: "all",
    visibleHostIds: hostIds,
  } as unknown as ViewerAccess);
  expect(hosts.map(({ hostId }) => hostId)).toEqual(hostIds.slice(0, 200));
  expect(activeHosts).toBe(200 + [first, edge, asked].length);
  expect([rows, days]).toEqual([hostIds.slice(0, 200), hostIds.slice(0, 200)]);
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

test("partial machine metrics are sent only to readers that opt in", () => {
  const full = {
    hostId: "a".repeat(32),
    metrics24h: {
      completedAttempts: 1,
      failedAttempts: 1,
      abortedAttempts: 0,
      medianAttemptDurationMs: 2000,
      slotUtilizationPct: 20,
    },
  };
  const partial = {
    ...full,
    hostId: "b".repeat(32),
    metrics24h: {
      ...full.metrics24h,
      medianAttemptDurationMs: null,
    },
  };
  const hosts = [full, partial];
  for (const [kind, payload, expected] of [
    [
      "host.capacity",
      { items: hosts },
      { items: [full, { hostId: partial.hostId }] },
    ],
    [
      "viewer.snapshot",
      { health: { hosts } },
      { health: { hosts: [full, { hostId: partial.hostId }] } },
    ],
    [
      "viewer.batch",
      { healthDelta: { hosts } },
      { healthDelta: { hosts: [full, { hostId: partial.hostId }] } },
    ],
  ] as const) {
    const reply = { status: 200, message: { kind, payload } };
    expect(hostCapacityFields(reply, { partialHostMetrics: true })).toEqual(
      reply,
    );
    expect(hostCapacityFields(reply, {})).toEqual({
      status: 200,
      message: { kind, payload: expected },
    });
  }
});

test("a host whose disk is full names the results it holds up, to who may read them", () => {
  type Part = Pick<
    ViewerAccess,
    "repositories" | "capabilities" | "fleetScope" | "visibleHostIds"
  >;
  const part = (
    repository: string,
    capabilities: Part["capabilities"],
    fleetScope: "all" | "none" = "all",
  ): Part => ({
    repositories: [repository],
    capabilities,
    fleetScope,
    visibleHostIds: fleetScope === "none" ? [] : ["a"],
  });
  const repositories = [
    { repoId: "o/secret", repositoryId: "1" },
    { repoId: "o/open", repositoryId: "2" },
  ];
  /** The card of a viewer with these parts. The work is of `o/secret`. */
  const card = (
    parts: readonly Part[],
    { by = "disk", workId = "issue:12", isGroups = true } = {},
  ) => {
    const storage = {
      enrollments: () => [
        {
          hostId: "a",
          hostKind: "shared",
          boot: "boot",
          label: "Host",
          totalSlots: 2,
          status: "active",
        },
      ],
      quarantine: () => ({ active: false }),
      feedAskedAt: () => 0,
      hostReportedAt: () => 0,
      hostCapacityFacts: () => ({
        sample: {
          seen: 0,
          boot: "boot",
          report: {
            availableSlots: 0,
            activeAttempts: 2,
            limitedBy: by,
            unplacedWork: [
              { workId, reason: "The disk" },
              { workId: "issue:30", reason: "Offered only" },
            ],
          },
        },
        payerBarred: new Map(),
        attempts: [{ work_id: workId }, { work_id: "issue:21" }],
        effects: [],
        ownerLeaseRepos: [],
      }),
      hostMetrics24h: () => ({ ok: false }),
      workItem: (_: string, among: readonly string[]) =>
        among.includes("1") ? {} : undefined,
    } as unknown as FleetOptions["storage"];
    const { hosts } = createHostCapacity({
      storage,
      repositories,
      cursorKey: new Uint8Array(32),
      recoveryEpoch: 0,
      now: () => 0,
    }).summary({
      principalId: "viewer",
      grantRevision: 1,
      scopeDigest: "scope",
      ...joined(parts),
      ...(isGroups ? { parts } : {}),
    } as unknown as ViewerAccess);
    return hosts[0];
  };
  const named = (...asked: Parameters<typeof card>) =>
    card(...asked)?.circuitBreakerStates;
  const both = part("o/secret", ["work.read", "health.read"]);
  const it = [
    {
      dependency: "disk:issue:12",
      state: "open" as const,
      opensUntilAtMs: null,
    },
  ];
  expect(named([both])).toEqual(it);
  expect(named([both], { isGroups: false })).toEqual(it);
  // Every other viewer of the machine learns of the disk, and of no result.
  const others: (readonly [readonly Part[], boolean])[] = [
    [[part("o/secret", ["health.read"])], true],
    [[part("o/secret", ["health.read"])], false],
    [[part("o/secret", ["fleet.read"])], false],
    [[part("o/open", ["work.read", "health.read"])], true],
    [
      [part("o/secret", ["fleet.read"]), part("o/open", ["work.read"], "none")],
      true,
    ],
  ];
  for (const [parts, isGroups] of others) {
    const shown = card(parts, { isGroups });
    expect(shown?.limitedBy).toBe("disk");
    expect(shown?.circuitBreakerStates).toEqual([]);
  }
  expect(
    named([part("o/secret", ["work.read", "health.read"], "none")]) ?? [],
  ).toEqual([]);
  expect(named([both], { by: "paused" })).toEqual([]);
  // The protocol takes at most 128 characters, and two long names stay two.
  const long = (last: string) =>
    named([both], { workId: `issue:${"a".repeat(121)}${last}` })?.[0]
      ?.dependency ?? "";
  expect(long("1")).toMatch(/^disk:issue:a+:[a-f0-9]{64}$/);
  expect(long("1")).toHaveLength(128);
  expect(long("1")).not.toBe(long("2"));
});

test("a machine's card names a held result only by the parts that show this machine, and only work the viewer may open", () => {
  type Part = Pick<
    ViewerAccess,
    "repositories" | "capabilities" | "fleetScope" | "visibleHostIds"
  >;
  const repositories = ["own", "other", "foreign"].map((name) => ({
    repoId: `o/${name}`,
    repositoryId: name,
  }));
  /** One result of each repository, and one of none, waits for the disk. */
  const HELD = ["own", "other", "foreign", "none"];
  const storage = {
    enrollments: () =>
      ["a", "b"].map((hostId) => ({
        hostId,
        hostKind: "shared",
        boot: "boot",
        label: "Host",
        totalSlots: 4,
        status: "active",
      })),
    quarantine: () => ({ active: false }),
    feedAskedAt: () => 0,
    hostReportedAt: () => 0,
    hostCapacityFacts: () => ({
      sample: {
        seen: 0,
        boot: "boot",
        report: {
          availableSlots: 0,
          activeAttempts: 4,
          limitedBy: "disk",
          unplacedWork: HELD.map((workId) => ({ workId, reason: "The disk" })),
        },
      },
      payerBarred: new Map(),
      attempts: HELD.map((work_id) => ({ work_id })),
      effects: [],
      ownerLeaseRepos: [],
    }),
    hostMetrics24h: () => ({ ok: false }),
    workItem: (workId: string, among: readonly string[]) =>
      among.includes(workId) ? {} : undefined,
  } as unknown as FleetOptions["storage"];
  const fleet = createHostCapacity({
    storage,
    repositories,
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 0,
    now: () => 0,
  });
  /** What the card of machine `a` names, and undefined without a card. */
  function named(parts: readonly Part[], isGroups: boolean) {
    const access = {
      principalId: "viewer",
      grantRevision: 1,
      scopeDigest: "scope",
      ...joined(parts),
      ...(isGroups ? { parts } : {}),
    } as unknown as ViewerAccess;
    const card = fleet
      .summary(access)
      .hosts.find(({ hostId }) => hostId === "a");
    const page = fleet.page({}, access);
    expect(page.ok && page.value.items.find((x) => x.hostId === "a")).toEqual(
      card as never,
    );
    return card?.circuitBreakerStates.map(({ dependency }) => dependency);
  }
  const part = (
    fleetScope: Part["fleetScope"],
    visibleHostIds: string[],
    names: string[],
    ...capabilities: Part["capabilities"][number][]
  ): Part => ({
    repositories: names.map((name) => `o/${name}`),
    capabilities,
    fleetScope,
    visibleHostIds,
  });
  const all = (names: string[], ...more: Part["capabilities"][number][]) =>
    part("all", ["a", "b"], names, "fleet.read", ...more);
  const team = (
    host: string,
    names: string[],
    ...more: Part["capabilities"][number][]
  ) => part("team-scoped", [host], names, "fleet.read", ...more);
  const reader = (...names: string[]) => part("none", [], names, "work.read");

  const cases: Readonly<
    Record<string, readonly [readonly Part[], readonly string[] | undefined]>
  > = {
    "the whole fleet, may read": [
      [all(["own", "other"], "work.read")],
      ["own", "other"],
    ],
    "the whole fleet, may not read": [[all(["own", "other"])], []],
    "the whole fleet, reads by a second group": [
      [all(["own", "other"]), reader("own")],
      ["own"],
    ],
    "the whole fleet, reads by a second group what this one does not have": [
      [all(["own"], "work.read"), reader("other")],
      ["own"],
    ],
    // A team learns of no hold of a machine at all.
    "one team, may read": [[team("a", ["own"], "work.read")], []],
    "one team, may not read": [[team("a", ["own"])], []],
    "one team of another machine": [
      [team("b", ["own"], "work.read")],
      undefined,
    ],
    "two teams of the machine": [
      [team("a", ["own"], "work.read"), team("a", ["other"], "work.read")],
      [],
    ],
    "the whole fleet, and a team of this machine that reads the other work": [
      [all(["own"], "work.read"), team("a", ["other"], "work.read")],
      ["own", "other"],
    ],
    "the whole fleet, and a team of this machine that may not read": [
      [all(["own"], "work.read"), team("a", ["other"])],
      ["own"],
    ],
    "the whole fleet, and a team of another machine that reads the other work":
      [[all(["own"], "work.read"), team("b", ["other"], "work.read")], ["own"]],
    "the whole fleet without reading, and a team of another machine": [
      [all(["own"]), team("b", ["other"], "work.read")],
      [],
    ],
  };
  expect(
    Object.fromEntries(
      Object.entries(cases).map(([who, [parts]]) => [who, named(parts, true)]),
    ),
  ).toEqual(
    Object.fromEntries(
      Object.entries(cases).map(([who, [, names]]) => [
        who,
        names?.map((name) => `disk:${name}`),
      ]),
    ),
  );
  // A grant of the administrator has no parts.
  expect(named([all(["own"], "work.read")], false)).toEqual(["disk:own"]);
  expect(named([all(["own"])], false)).toEqual([]);
});
