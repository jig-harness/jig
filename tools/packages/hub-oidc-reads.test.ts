// Scope: what the reads, the notices and the merges of a whole Hub give people
// of a company's identity provider: a group's part comes from the session, and
// no part lends another its hosts, its health or its merges.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type { GroupGrant } from "../../packages/hub/src/core/viewer/group-access.ts";
import { adoptProvider } from "../../packages/hub/src/program/adopt-provider.ts";
import type {
  MergeStatusReply,
  ViewerSnapshotReply,
  WorkListReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { DELIVERED_USAGE_PATH } from "../../packages/protocol/src/delivered-usage.ts";
import { HEALTH_TOTALS_PATH } from "../../packages/protocol/src/health-totals.ts";
import type { PushNotificationPayload } from "../../packages/protocol/src/web-push.ts";
import { WORK_ROUNDS_PATH } from "../../packages/protocol/src/work-rounds.ts";
import { PATCH } from "./hub-effects-fixture.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  DESKTOP,
  EVIDENCE,
  keep,
  publisherPoll,
  wish,
} from "./hub-merge-fixture.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import {
  nameOf,
  oidcSettings,
  READERS,
  type SignedIn,
  signedIn,
  storeOrders,
} from "./hub-oidc-fixture.ts";
import {
  ask,
  bearer,
  browser,
  DAY,
  frame,
  HOUR,
  issue,
  refused,
  terms,
} from "./hub-viewer-requests.ts";
import { claimItem, enrollHost } from "./hub-viewer-inbox-fixture.ts";
import {
  decryptPush,
  keepReadyPull,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import {
  HIDDEN,
  ISSUE,
  openWork,
  PULL,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";
import { endAttempts } from "./hub-work-list-scale-fixture.ts";

/** Reads the second repository with every host, and its health. */
const WATCHERS: GroupGrant = {
  group: "watchers",
  repositories: [SECRETS.repoId],
  capabilities: ["work.read", "health.read"],
  fleetScope: "all",
};
const APPROVAL = "0123456789abcdef01234567";
const MACHINE = "e".repeat(32);

const personal = (sub: string, changed: object = {}) => ({
  ...terms,
  capabilities: ["work.read"] as const,
  viewer: `oidc-subject:${sub}`,
  ...changed,
});

async function snapshot(browser: SignedIn, views: string[]) {
  const reply = await browser.read("/feed/snapshot", "viewer.snapshot", {
    views,
  });
  expect(reply.status).toBe(200);
  return reply.payload as unknown as ViewerSnapshotReply["payload"];
}

/** A proposal of each of these issues waits for approval on one shared host. */
async function waitingProposals(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
  issues: readonly string[] = [ISSUE, HIDDEN],
) {
  const enrolled = await enrollHost(hub, scratch, [
    WIDGETS.repoId,
    SECRETS.repoId,
  ]);
  for (const [n, workId, repository] of [
    ["1", ISSUE, WIDGETS],
    ["2", HIDDEN, SECRETS],
  ] as const) {
    if (!issues.includes(workId)) continue;
    const leaseId = n.repeat(32);
    const { attempt } = await claimItem(
      hub,
      scratch,
      enrolled,
      workId,
      `offer-${n}`,
      leaseId,
      1,
      `topic-${n}`,
      repository.repositoryId,
    );
    await enrolled.report({
      idempotencyKey: `proposal-${n}`,
      workId,
      attempt,
      leaseId,
      resultKind: "proposal",
      outcome: "proposed",
      evidenceRevision: 1,
      completedAtMs: scratch.clock.now(),
      patchDigest: PATCH,
      approvalId: APPROVAL,
    });
  }
  return enrolled.hostId;
}

test("a group shows its hosts beside its own repositories and no others", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS, WATCHERS);
  await using hub = await openWork(scratch, { oidc });
  const hostId = await waitingProposals(hub, scratch);
  const both = await signedIn(hub, "both", ["readers", "watchers"]);
  const show = async (workId: string) => {
    const reply = await both.read("/feed/work/show", "work.show", { workId });
    expect(reply.status).toBe(200);
    return JSON.stringify(reply.payload);
  };
  expect(await show(HIDDEN)).toContain(hostId);
  const shown = await show(ISSUE);
  expect(shown).not.toContain(hostId);
  expect(shown).not.toContain(APPROVAL);
  const { rows, inbox, health } = await snapshot(both, [
    "work",
    "inbox",
    "health",
  ]);
  const row = (workId: string) =>
    JSON.stringify(rows.find((one) => one.workId === workId));
  expect(row(HIDDEN)).toContain(APPROVAL);
  expect(row(ISSUE)).toContain(ISSUE);
  expect(row(ISSUE)).not.toContain(APPROVAL);
  expect(inbox?.map(({ workId }) => workId)).toEqual([HIDDEN]);
  expect(health?.hosts?.map((host) => host.hostId)).toEqual([hostId]);
  // The readers alone see no host at all.
  const reader = await signedIn(hub, "reader", ["readers"]);
  expect((await snapshot(reader, ["work", "inbox"])).inbox).toEqual([]);
});

test("health and hosts of two groups never add up to a view of machines", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(
    { ...READERS, capabilities: ["work.read", "health.read"] },
    { ...WATCHERS, capabilities: ["work.read"] },
  );
  await using hub = await openWork(scratch, { oidc });
  const hostId = await waitingProposals(hub, scratch);
  const both = await signedIn(hub, "both", ["readers", "watchers"]);
  for (const workId of [ISSUE, HIDDEN])
    expect(
      JSON.stringify(
        (await both.read("/feed/work/show", "work.show", { workId })).payload,
      ),
    ).not.toContain(hostId);
  expect(await both.read("/feed/health/use", "health.use", {})).toEqual(
    refused(403, "outside-scope"),
  );
  expect(
    await both.read("/feed/work/list", "work.list", {
      filter: { endedOn: { hostId: MACHINE, outcome: "failed" } },
    }),
  ).toEqual(refused(403, "outside-scope"));
  expect(
    (await both.read("/feed/fleet/hosts", "host.capacity")).payload,
  ).toMatchObject({ items: [] });
});

test("measurement and health read a group's part from its session, which the stored grant never holds", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS, WATCHERS);
  await using hub = await openWork(scratch, { oidc });
  endAttempts(hub, MACHINE, scratch.clock.now(), 3, 3, 2);
  const watcher = await signedIn(hub, "watcher", ["watchers"]);
  const totals = (browser: SignedIn) =>
    browser.read(HEALTH_TOTALS_PATH, "health.totals", { days: 7 });
  const deliveries = (browser: SignedIn) =>
    browser.read(DELIVERED_USAGE_PATH, "health.deliveries", { days: 7 });
  const covers = { status: 200, payload: { covers: [SECRETS.repoId] } };
  expect(await totals(watcher)).toMatchObject(covers);
  expect(await deliveries(watcher)).toMatchObject(covers);
  expect(
    await watcher.read("/feed/health/use", "health.use", {}),
  ).toMatchObject({ status: 200 });
  expect(
    await watcher.read("/feed/work/list", "work.list", {
      filter: { endedOn: { hostId: MACHINE, outcome: "failed" } },
    }),
  ).toMatchObject({ status: 200 });
  expect(
    await watcher.read(WORK_ROUNDS_PATH, "work.rounds", {
      workId: PULL,
    }),
  ).toEqual(refused(403, "outside-scope"));
  const reader = await signedIn(hub, "reader", ["readers"]);
  expect(
    await reader.read(WORK_ROUNDS_PATH, "work.rounds", { workId: PULL }),
  ).toMatchObject({ status: 200 });
  expect(await totals(reader)).toEqual(refused(403, "outside-scope"));
  expect(await deliveries(reader)).toEqual(refused(403, "outside-scope"));
  expect(await reader.read("/feed/health/use", "health.use", {})).toEqual(
    refused(403, "outside-scope"),
  );
  for (const sub of ["watcher", "reader"])
    expect(hub.hub.findViewer(nameOf(sub))).toMatchObject({
      repositories: [],
      capabilities: [],
      fleetScope: "none",
    });
});

test("the measurement reads check the session of a group's part again themselves", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(WATCHERS);
  await using hub = await openWork(scratch, { oidc });
  await hub.admin.allowViewer(
    personal("both", { capabilities: ["work.read", "health.read"] }),
  );
  const both = await signedIn(hub, "both", ["watchers"]);
  const issued = await both.read("/feed/tokens/issue", "viewer.token.issue", {
    ...issue("one").payload,
    capabilities: ["work.read", "health.read"],
  });
  const cli = bearer(issued.payload.token);
  const covered = async () =>
    (
      await ask(
        hub,
        "feed",
        HEALTH_TOTALS_PATH,
        cli,
        frame("health.totals", { days: 7 }),
      )
    ).payload;
  expect(await covered()).toMatchObject({
    covers: [WIDGETS.repoId, SECRETS.repoId],
  });
  // What a read was admitted with doesn't matter once the session has ended.
  const { grantRevision = 0 } = hub.hub.findViewer(nameOf("both")) ?? {};
  const part = {
    capabilities: ["work.read"],
    repositories: [SECRETS.repoId],
    sessionHash: hub.hub.findToken(issued.payload.tokenId)?.sessionHash ?? "",
  } as const;
  const measured = () =>
    hub.hub.measurementTotals(
      {
        subject: `viewer:${nameOf("both")}`,
        grantRevision,
        repositories: [WIDGETS, SECRETS],
        parts: [part],
      },
      { resolution: "day", startMs: 0, measure: "merges" },
    );
  expect(measured()).toMatchObject({ ok: true, covers: [SECRETS.repoId] });
  expect((await both.leave()).status).toBe(200);
  expect(measured()).toMatchObject({ ok: false, code: "outside-scope" });
  expect(await covered()).toMatchObject({ covers: [WIDGETS.repoId] });
});

/** A Hub whose push service keeps what it was sent. */
async function openPush(
  scratch: ReturnType<typeof enrollmentScratch>,
  oidc: () => ReturnType<typeof oidcSettings>["settings"] | undefined,
) {
  const device = makeDevice();
  const sent: string[] = [];
  const kinds: PushNotificationPayload["kind"][] = [];
  const hub = await openWork(scratch, {
    oidc,
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: PUBLIC_DNS,
      coalesceMs: 10,
      sendRaw: async (request) => {
        sent.push(request.pinned.url.pathname.slice(1));
        kinds.push(decryptPush(request.body, device).kind);
        return { status: 201, retryAfterHeader: null };
      },
    },
  });
  return {
    hub,
    kinds,
    subscribe: async (browser: Pick<SignedIn, "read">, name: string) =>
      expect(
        await browser.read("/feed/push/subscribe", "push.subscribe", {
          endpoint: `https://fcm.googleapis.com/${name}`,
          keys: device.keys,
          eventKinds: ["pr-ready", "publication-waiting"],
        }),
      ).toMatchObject({ status: 200 }),
    /** The devices told since the last look. */
    async told() {
      await pushOf(hub).flush();
      return sent.splice(0).sort();
    },
    ready(prNumber: number, repository = WIDGETS) {
      scratch.advance(1_000);
      return keepReadyPull(hub, scratch.clock.now(), {
        prNumber,
        headSha: String(prNumber % 10).repeat(40),
        repository,
      });
    },
  };
}

test("a device is told of what the groups of its own session may read, until that session ends", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS, WATCHERS);
  const { hub, subscribe, told, ready } = await openPush(scratch, oidc);
  await using _ = hub;
  const laptop = await signedIn(hub, "one", ["readers"]);
  const phone = await signedIn(hub, "one", ["watchers"]);
  await subscribe(laptop, "laptop");
  await subscribe(phone, "phone");
  await told();
  await ready(21);
  expect(await told()).toEqual(["laptop"]);
  await ready(22, SECRETS);
  expect(await told()).toEqual(["phone"]);
  await laptop.leave();
  expect(pushOf(hub).store.countForViewer(nameOf("one"))).toBe(1);
  await ready(23);
  expect(await told()).toEqual([]);
  scratch.advance(12 * HOUR);
  await ready(24, SECRETS);
  expect(await told()).toEqual([]);
});

test("a device hears no more of a group that the mapping dropped", async () => {
  using scratch = enrollmentScratch();
  const { settings, oidc } = oidcSettings(READERS);
  const { hub, subscribe, told, ready } = await openPush(scratch, oidc);
  await using _ = hub;
  await subscribe(await signedIn(hub, "one", ["readers"]), "laptop");
  await told();
  await ready(31);
  expect(await told()).toEqual(["laptop"]);
  settings.groupGrants = [];
  await hub.restart();
  await ready(32);
  expect(await told()).toEqual([]);
});

test("a device hears nothing once company sign-in is turned off, whatever its person was allowed, and the owner's goes on", async () => {
  using scratch = enrollmentScratch();
  const { settings } = oidcSettings(READERS);
  let on = true;
  const { hub, subscribe, told, ready } = await openPush(scratch, () =>
    on ? settings : undefined,
  );
  await using _ = hub;
  await hub.admin.allowViewer({ ...terms, viewer: nameOf("one") });
  await subscribe(await signedIn(hub, "one", ["readers"]), "laptop");
  const owner = await browser(hub);
  await subscribe(
    {
      read: (path, kind, payload = {}) =>
        ask(hub, "feed", path, owner, frame(kind, payload)),
    },
    "owner",
  );
  await told();
  await ready(41);
  expect(await told()).toEqual(["laptop", "owner"]);
  on = false;
  await hub.restart();
  expect(pushOf(hub).store.countForViewer(nameOf("one"))).toBe(0);
  await ready(42);
  expect(await told()).toEqual(["owner"]);
  on = true;
  await hub.restart();
  await ready(43);
  expect(await told()).toEqual(["owner"]);
});

test("a start that could not record the end of company sign-in forgets no device", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  const { hub, subscribe } = await openPush(scratch, oidc);
  await using _ = hub;
  await subscribe(await signedIn(hub, "one", ["readers"]), "laptop");
  const { store } = pushOf(hub);
  const refusal = { ok: false, code: "grant-unavailable" } as const;
  const adoptGroupGrants = () => Promise.resolve(refusal);
  expect(await adoptProvider({ adoptGroupGrants }, undefined, store)).toEqual(
    refusal,
  );
  expect(store.countForViewer(nameOf("one"))).toBe(1);
});

test("a proposal on a host is told only where one group gives the repository and the host", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS, WATCHERS);
  const { hub, kinds, subscribe, told } = await openPush(scratch, oidc);
  await using _ = hub;
  await subscribe(await signedIn(hub, "x", ["readers"]), "reader");
  await subscribe(await signedIn(hub, "y", ["watchers"]), "watcher");
  await told();
  await waitingProposals(hub, scratch);
  expect(await told()).toEqual(["watcher"]);
  expect(kinds).toEqual(["publication-waiting"]);
});

test("a person of both groups is not told of a proposal whose host the other group shows", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS, WATCHERS);
  const { hub, subscribe, told } = await openPush(scratch, oidc);
  await using _ = hub;
  await subscribe(
    await signedIn(hub, "both", ["readers", "watchers"]),
    "laptop",
  );
  await told();
  await waitingProposals(hub, scratch, [ISSUE]);
  expect(await told()).toEqual([]);
});

/** A person who may merge in the first repository under their own terms, and
 * reads the second through a group. A publisher host is ready to send. */
async function merging(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
  lifetimeMs: number,
  mode: "merge" | "when-ready" = "merge",
) {
  const enrolled = await enrollHost(hub, scratch, [
    WIDGETS.repoId,
    SECRETS.repoId,
  ]);
  const enrollment = enrolled.host.state.current();
  let next = 0;
  const signed = (payload: object) =>
    signedBy(enrollment, hub.pin, scratch.clock, "/v1/merge/send", {
      kind: "merge.send",
      v: 1,
      id: `publisher-${++next}`,
      payload,
    } as never)();
  const allow = (changed: object = {}) =>
    hub.admin.allowViewer({
      ...personal("merger"),
      capabilities: ["work.read", "work.merge"],
      forgeLogin: "merger-github",
      lifetimeMs,
      ...changed,
    });
  await allow();
  // Only a pull request that isn't ready yet can wait for that.
  const draft = mode === "when-ready";
  for (const repository of [WIDGETS, SECRETS])
    await keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      repository,
      draft,
    });
  const poll = {
    ...publisherPoll,
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  };
  expect(await signed(poll)).toMatchObject({ status: 200 });
  const controls = async (browser: SignedIn, workIds: string[]) => {
    const reply = await browser.read(
      "/feed/merge/show",
      "merge.show",
      { workIds },
      DESKTOP,
    );
    expect(reply.status).toBe(200);
    return (reply.payload as unknown as MergeStatusReply["payload"]).items;
  };
  const asked = async (browser: SignedIn, workId: string) => {
    const [control] = await controls(browser, [workId]);
    assert(control);
    return browser.read(
      "/feed/merge/wish",
      "merge.wish",
      wish(control.evidenceRevision, { workId, mode, idempotencyKey: workId }),
      DESKTOP,
    );
  };
  return { allow, asked, controls, poll, signed };
}

const OTHER_PULL = `pull:github.com:${SECRETS.repositoryId}:7`;

test("a group never lends a person's merge right its repositories", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(WATCHERS);
  await using hub = await openWork(scratch, { oidc });
  const { asked, controls } = await merging(hub, scratch, 90 * DAY);
  const merger = await signedIn(hub, "merger", ["watchers"]);
  expect(await controls(merger, [PULL, OTHER_PULL])).toEqual([
    expect.objectContaining({ workId: PULL, button: "merge" }),
    expect.objectContaining({ workId: OTHER_PULL, button: "none" }),
  ]);
  expect(await asked(merger, OTHER_PULL)).toEqual(
    refused(403, "outside-scope"),
  );
  expect(await asked(merger, PULL)).toMatchObject({ status: 200 });
});

test("a merge that was asked for outlives a sign-in that moves the record's end, and ends with the person's own terms", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(WATCHERS);
  await using hub = await openWork(scratch, { oidc });
  const { asked, controls, poll, signed } = await merging(
    hub,
    scratch,
    2 * HOUR,
  );
  const merger = await signedIn(hub, "merger", ["watchers"]);
  expect(await asked(merger, PULL)).toMatchObject({ status: 200 });
  const revision = hub.hub.findViewer(nameOf("merger"))?.grantRevision ?? 0;
  scratch.advance(60_000);
  const again = await signedIn(hub, "merger", ["watchers"]);
  expect(hub.hub.findViewer(nameOf("merger"))?.grantRevision).toBe(
    revision + 1,
  );
  const [control] = await controls(again, [PULL]);
  expect(control?.wish?.stage).not.toBe("ended");
  const requestId = control?.wish?.requestId;
  assert(requestId);
  expect(await signed(poll)).toMatchObject({
    payload: { step: "prepare", target: { forgeLogin: "merger-github" } },
  });
  // The session goes on for hours. The merge right doesn't.
  scratch.advance(2 * HOUR);
  const late = await signed({
    step: "reserve",
    requestId,
    evidence: EVIDENCE,
  });
  expect(late.payload).not.toHaveProperty("reservation");
  expect((await controls(again, [OTHER_PULL]))[0]).toMatchObject({
    button: "none",
  });
});

test("a merge that was asked for ends when the person's own terms lose the repository", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  const { allow, asked, controls, poll, signed } = await merging(
    hub,
    scratch,
    90 * DAY,
  );
  const merger = await signedIn(hub, "merger", ["readers"]);
  expect(await asked(merger, PULL)).toMatchObject({ status: 200 });
  await allow({ repositories: [SECRETS.repoId] });
  expect(await signed(poll)).toMatchObject({ payload: { step: "settled" } });
  // The group still reads the pull request, and the wish on it is over.
  const [control] = await controls(merger, [PULL]);
  expect(control).toMatchObject({ workId: PULL, button: "none" });
  expect(control?.wish?.stage).toBe("ended");
});

/** The merger's wish on a draft, which waits until it is ready. */
async function waitingMerge(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
  lifetimeMs: number,
) {
  const { allow, asked, controls, poll, signed } = await merging(
    hub,
    scratch,
    lifetimeMs,
    "when-ready",
  );
  const merger = await signedIn(hub, "merger", ["watchers", "readers"]);
  expect(await asked(merger, PULL)).toMatchObject({ status: 200 });
  return {
    allow,
    merger,
    async stage(browser: SignedIn) {
      expect(await signed(poll)).toMatchObject({ status: 200 });
      return (await controls(browser, [PULL]))[0]?.wish?.stage;
    },
  };
}

test("a merge that waits for a draft outlives a sign-in that moves the record's end, and ends with the person's own terms", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(WATCHERS, READERS);
  await using hub = await openWork(scratch, { oidc });
  const { stage } = await waitingMerge(hub, scratch, 2 * HOUR);
  const { grantRevision = 0 } = hub.hub.findViewer(nameOf("merger")) ?? {};
  scratch.advance(60_000);
  const again = await signedIn(hub, "merger", ["watchers", "readers"]);
  expect(hub.hub.findViewer(nameOf("merger"))).toMatchObject({
    grantRevision: grantRevision + 1,
  });
  expect(await stage(again)).toBe("waiting");
  // The session goes on for hours. The merge right doesn't.
  scratch.advance(2 * HOUR);
  expect(await stage(again)).toBe("ended");
});

test("a merge that waits for a draft ends when the person's own terms lose the repository", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(WATCHERS, READERS);
  await using hub = await openWork(scratch, { oidc });
  const { allow, merger, stage } = await waitingMerge(hub, scratch, 90 * DAY);
  expect(await stage(merger)).toBe("waiting");
  await allow({ repositories: [SECRETS.repoId] });
  expect(await stage(merger)).toBe("ended");
});

test("a message goes to the Inbox of a repository that one part both names and operates", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  storeOrders(hub);
  await hub.admin.allowViewer(
    personal("asker", {
      repositories: [SECRETS.repoId],
      capabilities: ["work.read", "work.operate"],
    }),
  );
  const asker = await signedIn(hub, "asker", ["readers"]);
  const post = ({ repoId }: typeof WIDGETS, key: string) =>
    asker.read("/feed/inbox", "inbox.post", {
      repoId,
      kind: "message",
      text: "Done.",
      idempotencyKey: key,
    });
  expect(await post(WIDGETS, "one")).toEqual(refused(403, "outside-scope"));
  expect(await post(SECRETS, "two")).toMatchObject({ status: 200 });
});

test("the list of a machine's ended work counts only the group's repositories", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS, WATCHERS);
  await using hub = await openWork(scratch, { oidc });
  endAttempts(hub, MACHINE, scratch.clock.now(), 12, 12, 2);
  const both = await signedIn(hub, "both", ["readers", "watchers"]);
  const reply = await both.read("/feed/work/list", "work.list", {
    filter: { endedOn: { hostId: MACHINE, outcome: "failed" } },
  });
  // Issue 12 is in the repository that shows this person no machine.
  expect(reply).toMatchObject({ status: 200 });
  const { items } = reply.payload as unknown as WorkListReply["payload"];
  expect(items).toEqual([]);
});
