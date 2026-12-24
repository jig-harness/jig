import { expect, test } from "bun:test";
import { accountHealth } from "../../packages/hub/src/adapters/viewer/account-budgets.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import { ISSUE, openWork, storeWork } from "./hub-work-fixture.ts";

test("the Hub shows one shared budget, keeps unknowns, and excludes account data outside the fleet grant", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "budget-test");
  const first = await openHost(scratch, hub).join();
  const second = await openHost(scratch, hub, "second").join();
  const nowMs = scratch.clock.now();
  const shared = {
    name: "Team Claude",
    provider: "anthropic",
    shared: true,
    readAtMs: nowMs,
    limitUntilMs: null,
    windows: [
      {
        name: "weekly",
        usedPercent: 0,
        resetsAtMs: nowMs + 86_400_000,
        reservePercent: 20,
      },
    ],
  };
  const unknown = {
    name: "Gateway",
    provider: "openscale",
    shared: false,
    readAtMs: null,
    limitUntilMs: nowMs + 3_600_000,
    windows: [],
  };
  const tell = (
    host: typeof first,
    accountBudgets: object[],
    hostSampleSeq = 1,
  ) =>
    signedBy(
      host,
      hub.pin,
      scratch.clock,
      "/v1/status",
      frame("host.status", {
        hostSampleSeq,
        sampledAtMs: scratch.clock.now(),
        totalSlots: 4,
        availableSlots: 4,
        activeAttempts: 0,
        degraded: false,
        accountBudgets,
      }),
    )();

  const sameName = { ...unknown, limitUntilMs: nowMs + 7_200_000 };
  expect((await tell(first, [shared, unknown, sameName])).status).toBe(200);
  expect((await tell(second, [shared])).status).toBe(200);
  expect(
    (await tell(first, [{ ...unknown, token: "secret-field" }], 2)).status,
  ).toBe(400);
  const allow = (fleetScope: "all" | "none") =>
    hub.admin.allowViewer({
      ...terms,
      capabilities: ["work.read", "health.read"],
      fleetScope,
    });
  const read = () =>
    ask(
      hub,
      "feed",
      "/feed/snapshot",
      asAlice,
      frame("viewer.snapshot", { views: ["health"] }),
    );
  await allow("all");
  expect(await read()).toMatchObject({
    status: 200,
    payload: { health: { accounts: [shared, unknown, sameName] } },
  });
  // Only a viewer that asks for it gets the reason: older ones refuse the field.
  const why = { ...unknown, noReading: "no-limit-published" };
  scratch.advance(1_000);
  const detailed = {
    ...shared,
    models: ["claude-sonnet"],
    noReading: "access-expired",
  };
  const timed = {
    ...detailed,
    windows: detailed.windows.map((window) => ({
      ...window,
      durationMs: 7 * 86_400_000,
    })),
  };
  expect((await tell(first, [timed, why], 3)).status).toBe(200);
  expect(await read()).toMatchObject({ status: 200 });
  const accountsOf = async (headers: Record<string, string>) =>
    (
      (
        await ask(
          hub,
          "feed",
          "/feed/snapshot",
          { ...asAlice, ...headers },
          frame("viewer.snapshot", { views: ["health"] }),
        )
      ).payload as unknown as { health: { accounts: unknown } }
    ).health.accounts;
  expect(await accountsOf({})).toEqual([shared, unknown]);
  expect(await accountsOf({ "x-jig-account-reasons": "1" })).toEqual([
    { ...shared, noReading: "access-expired" },
    why,
  ]);
  expect(await accountsOf({ "x-jig-account-details": "1" })).toEqual([
    { ...shared, models: ["claude-sonnet"] },
    unknown,
  ]);
  expect(
    await accountsOf({
      "x-jig-account-reasons": "1",
      "x-jig-account-details": "1",
    }),
  ).toEqual([detailed, why]);
  expect(
    await accountsOf({
      "x-jig-account-reasons": "1",
      "x-jig-account-details": "1",
      "x-jig-account-window-duration": "1",
    }),
  ).toEqual([timed, why]);
  // A scope that shows a shared host for one repository shows no account.
  for (const fleetScope of ["owned", "team-scoped"] as const)
    expect(
      accountHealth(
        hub.hub,
        {
          repositories: [],
          capabilities: ["work.read", "health.read"],
          fleetScope,
          visibleHostIds: [first.hostId, second.hostId],
        },
        [],
        true,
        nowMs,
      ),
    ).toEqual({});
  await allow("none");
  const narrow = await read();
  expect(narrow.status).toBe(200);
  expect(JSON.stringify(narrow.payload)).not.toContain("Team Claude");
  expect(JSON.stringify(narrow.payload)).not.toContain("Gateway");
});

test("only viewers of waiting work get its recovery time, without an account name", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const host = await openHost(scratch, hub).join();
  const nowMs = scratch.clock.now();
  const untilMs = nowMs + 600_000;
  storeWork(hub, (db) =>
    db.run(
      "INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility) VALUES ('work',?,?,1,1,1,?)",
      [
        ISSUE,
        ISSUE,
        JSON.stringify({
          waitingForHost: true,
          waiting: { status: "waiting", reasons: [{ code: "capacity-limit" }] },
        }),
      ],
    ),
  );
  const tell = signedBy(
    host,
    hub.pin,
    scratch.clock,
    "/v1/status",
    frame("host.status", {
      hostSampleSeq: 1,
      sampledAtMs: nowMs,
      availableSlots: 0,
      activeAttempts: 0,
      degraded: true,
      quotaBlockedUntilMs: untilMs,
      accountBudgets: [
        {
          name: "Team Claude",
          provider: "anthropic",
          shared: true,
          readAtMs: null,
          limitUntilMs: untilMs,
          windows: [],
        },
      ],
    }),
  );
  expect((await tell()).status).toBe(200);
  const read = () =>
    ask(
      hub,
      "feed",
      "/feed/snapshot",
      asAlice,
      frame("viewer.snapshot", { views: ["work"] }),
    );
  const shown = await read();
  expect(shown).toMatchObject({
    status: 200,
    payload: { health: { capacityWaitUntilMs: untilMs } },
  });
  expect(JSON.stringify(shown.payload)).not.toContain("Team Claude");

  storeWork(hub, (db) =>
    db.run(
      "UPDATE work_order SET eligibility=json_remove(eligibility,'$.waitingForHost') WHERE work_id=?",
      [ISSUE],
    ),
  );
  expect(JSON.stringify((await read()).payload)).not.toContain(
    "capacityWaitUntilMs",
  );
  storeWork(hub, (db) =>
    db.run(
      "UPDATE work_order SET eligibility=json_set(eligibility,'$.waitingForHost',1) WHERE work_id=?",
      [ISSUE],
    ),
  );

  await hub.admin.allowViewer({ ...terms, repositories: ["sample/secrets"] });
  expect(JSON.stringify((await read()).payload)).not.toContain(
    "capacityWaitUntilMs",
  );

  await hub.admin.allowViewer(terms);
  scratch.advance(121_000);
  expect(JSON.stringify((await read()).payload)).not.toContain(
    "capacityWaitUntilMs",
  );
});

test("capacityWait names what waits and which limited account blocks it, scoped and gated by details header", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const host = await openHost(scratch, hub).join();
  const nowMs = scratch.clock.now();
  const untilMs = nowMs + 600_000;
  storeWork(hub, (db) =>
    db.run(
      "INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility) VALUES ('work',?,?,1,1,1,?)",
      [
        ISSUE,
        ISSUE,
        JSON.stringify({
          waitingForHost: true,
          waiting: { status: "waiting", reasons: [{ code: "capacity-limit" }] },
        }),
      ],
    ),
  );
  const tell = signedBy(
    host,
    hub.pin,
    scratch.clock,
    "/v1/status",
    frame("host.status", {
      hostSampleSeq: 1,
      sampledAtMs: nowMs,
      availableSlots: 2,
      activeAttempts: 0,
      degraded: true,
      quotaWaits: [{ workId: ISSUE, untilMs }],
      accountBudgets: [
        {
          name: "Spent",
          provider: "openai",
          shared: false,
          readAtMs: nowMs,
          limitUntilMs: untilMs,
          windows: [
            {
              name: "weekly",
              usedPercent: 100,
              resetsAtMs: untilMs,
              reservePercent: null,
            },
          ],
        },
        {
          name: "Codex Team",
          provider: "openai",
          shared: false,
          readAtMs: nowMs,
          limitUntilMs: null,
          windows: [
            {
              name: "weekly",
              usedPercent: 40,
              resetsAtMs: untilMs,
              reservePercent: null,
            },
          ],
        },
        {
          name: "Other Spent",
          provider: "anthropic",
          shared: false,
          readAtMs: nowMs,
          limitUntilMs: untilMs + 3_600_000,
          windows: [
            {
              name: "weekly",
              usedPercent: 100,
              resetsAtMs: untilMs + 3_600_000,
              reservePercent: null,
            },
          ],
        },
      ],
    }),
  );
  expect((await tell()).status).toBe(200);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  const read = (headers: Record<string, string>) =>
    ask(
      hub,
      "feed",
      "/feed/snapshot",
      { ...asAlice, ...headers },
      frame("viewer.snapshot", { views: ["health"] }),
    );
  expect(await read({ "x-jig-account-details": "1" })).toMatchObject({
    status: 200,
    payload: {
      health: {
        capacityWaitUntilMs: untilMs,
        capacityWait: {
          items: 1,
          repositories: ["sample/widgets"],
          accounts: ["Spent"],
        },
      },
    },
  });
  const legacy = await read({});
  expect(legacy.status).toBe(200);
  expect(JSON.stringify(legacy.payload)).not.toContain('capacityWait"');

  await hub.admin.allowViewer({ ...terms, fleetScope: "none" });
  const narrow = await read({ "x-jig-account-details": "1" });
  expect(narrow).toMatchObject({
    status: 200,
    payload: {
      health: {
        capacityWaitUntilMs: untilMs,
        capacityWait: { items: 1, repositories: ["sample/widgets"] },
      },
    },
  });
  expect(JSON.stringify(narrow.payload)).not.toContain("Spent");
  expect(JSON.stringify(narrow.payload)).not.toContain("Codex Team");
  const narrowLegacy = await read({});
  expect(narrowLegacy.status).toBe(200);
  expect(JSON.stringify(narrowLegacy.payload)).not.toContain('capacityWait"');
});

test("the Hub stops reporting an expired account window even before the host reports again", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "budget-expiry");
  const host = await openHost(scratch, hub).join();
  const nowMs = scratch.clock.now();
  const shortReset = nowMs + 60_000;
  const weeklyReset = nowMs + 86_400_000;
  const tell = signedBy(
    host,
    hub.pin,
    scratch.clock,
    "/v1/status",
    frame("host.status", {
      hostSampleSeq: 1,
      sampledAtMs: nowMs,
      totalSlots: 2,
      availableSlots: 2,
      activeAttempts: 0,
      degraded: false,
      accountBudgets: [
        {
          name: "Team Codex",
          provider: "openai",
          shared: false,
          readAtMs: nowMs,
          limitUntilMs: null,
          windows: [
            {
              name: "short",
              usedPercent: 77,
              resetsAtMs: shortReset,
              reservePercent: 15,
            },
            {
              name: "weekly",
              usedPercent: 25,
              resetsAtMs: weeklyReset,
              reservePercent: null,
            },
          ],
        },
      ],
    }),
  );
  expect((await tell()).status).toBe(200);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  const read = () =>
    ask(
      hub,
      "feed",
      "/feed/snapshot",
      asAlice,
      frame("viewer.snapshot", { views: ["health"] }),
    );
  scratch.advance(60_000);
  expect(await read()).toMatchObject({
    status: 200,
    payload: {
      health: {
        accounts: [
          {
            name: "Team Codex",
            readAtMs: nowMs,
            windows: [
              {
                name: "short",
                usedPercent: null,
                resetsAtMs: null,
                reservePercent: 15,
              },
              {
                name: "weekly",
                usedPercent: 25,
                resetsAtMs: weeklyReset,
                reservePercent: null,
              },
            ],
          },
        ],
      },
    },
  });
  scratch.advance(86_400_000);
  expect(await read()).toMatchObject({
    status: 200,
    payload: {
      health: {
        accounts: [
          {
            name: "Team Codex",
            readAtMs: null,
            windows: [
              {
                name: "short",
                usedPercent: null,
                resetsAtMs: null,
                reservePercent: 15,
              },
            ],
          },
        ],
      },
    },
  });
});

test("the Hub keeps a host's report whose account windows name a fractional percent", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "budget-fraction");
  const host = await openHost(scratch, hub).join();
  const nowMs = scratch.clock.now();
  const tell = signedBy(
    host,
    hub.pin,
    scratch.clock,
    "/v1/status",
    frame("host.status", {
      hostSampleSeq: 1,
      sampledAtMs: nowMs,
      totalSlots: 2,
      availableSlots: 2,
      activeAttempts: 0,
      degraded: false,
      accountBudgets: [
        {
          name: "Team Gemini",
          provider: "openai",
          shared: false,
          readAtMs: nowMs,
          limitUntilMs: null,
          windows: [
            {
              name: "short",
              usedPercent: 59.800028800964355,
              resetsAtMs: nowMs + 3_600_000,
              reservePercent: 12.5,
            },
          ],
        },
      ],
    }),
  );
  expect((await tell()).status).toBe(200);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  const read = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    asAlice,
    frame("viewer.snapshot", { views: ["health"] }),
  );
  expect(read).toMatchObject({
    status: 200,
    payload: {
      health: {
        accounts: [
          {
            name: "Team Gemini",
            windows: [{ name: "short", usedPercent: 59, reservePercent: 13 }],
          },
        ],
      },
    },
  });
});
