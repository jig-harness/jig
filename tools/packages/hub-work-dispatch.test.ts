// Scope: direct dashboard dispatch (`OP-VIEW-21`, POST /feed/work/dispatch)
// through the trusted front to the Hub, its host feed and claim, its
// idempotency, its refusal classes, and coexistence with label-based pickup.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  createLinearPickupLabel,
  createLinearTriageCheck,
} from "../../packages/hub/src/intake/linear-pickup-label.ts";
import { createFront } from "../../packages/front/src/front.ts";
import {
  createIssueLister,
  type SourceRequest,
} from "../../packages/hub/src/intake/index.ts";
import {
  type IssueSource,
  takeTurns,
} from "../../packages/hub/src/program/issue-offers.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { canonicalDigest } from "../../packages/protocol/src/effect-journal.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHost,
  openHub,
  ORIGIN,
  request,
} from "./hub-enrollment-fixture.ts";
import { BASE, FORGE, REPO_ID, TEAM, WORKSPACE } from "./hub-intake-fixture.ts";
import {
  claim,
  feedOf,
  ISSUE,
  LEASE,
  REPO,
  SCOPE,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import {
  baseAnswer,
  issueAnswer,
  linearAnswer,
  linearIssue,
  list,
  openIssuesAnswer,
  openReads,
  REPOSITORY,
  success,
} from "./hub-read-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";
import {
  frame,
  issue as issueTokenFrame,
  terms,
} from "./hub-viewer-requests.ts";

const PARTITION = trackerPartition(FORGE);
const SERVE = "http://localhost";
const opened = { "X-Forwarded-Host": new URL(ORIGIN).host };
const as = (person: string) => ({ ...opened, "Tailscale-User-Login": person });
const asAlice = as("alice@example.com");
const PICKUP_LABEL = "jig:hub-pickup";
const DIGEST = `sha256:${"d".repeat(64)}`;

const helloFrame = frame("viewer.hello", {
  clientKind: "browser",
  protocolVersions: [1],
});

interface FixtureOptions {
  readonly capacity?: number;
  readonly quarantine?: boolean;
  readonly joinHost?: boolean;
}

async function openDirectDispatch(options: FixtureOptions = {}) {
  const { capacity = 100, quarantine = false, joinHost = true } = options;
  const scratch = enrollmentScratch();
  const inTurn = takeTurns();
  let sourceRef: IssueSource | undefined;
  const hub = await openHub(scratch, INSTANCE_ID, {
    repositories: [{ repositoryId: String(REPO_ID), repoId: REPO }],
    githubPickupLabel: PICKUP_LABEL,
    dispatchSource: () => sourceRef,
    inTurn,
    quarantine,
  });
  expect((await hub.hub.addPartition(PARTITION)).ok).toBe(true);
  // A restart opens the storage again: the readers follow it.
  const storage = new Proxy(hub.hub, {
    get(_, key) {
      const value: unknown = Reflect.get(hub.hub, key, hub.hub);
      return typeof value === "function" ? value.bind(hub.hub) : value;
    },
  });
  const reads = await openReads({
    storage,
    nowMs: scratch.clock.now,
    capacity,
    teamRepositories: new Map([[TEAM, String(REPO_ID)]]),
  });
  reads.answer("JigBase", () => baseAnswer());
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({ number: variables.number }),
  );
  sourceRef = {
    forgeId: FORGE,
    repositories: [REPOSITORY],
    scope: reads.scope,
    refresher: reads.refresher,
    reader: reads.github,
    pickupLabel: PICKUP_LABEL,
  };
  await hub.admin.allowViewer({
    ...terms,
    repositories: [REPO],
    capabilities: ["work.read", "work.operate", "health.read"],
  });
  const host = openHost(scratch, hub);
  if (joinHost) await host.join({ ...request, scope: SCOPE });
  let unix = "";
  let frontServer: ReturnType<typeof createFront>;
  async function openFront() {
    unix = join(scratch.directory, `front-${randomBytes(4).toString("hex")}`);
    frontServer = createFront({
      hubUrl: hub.listeners.feed.origin,
      dashboardOrigin: ORIGIN,
      secret: FRONT_SECRET,
    });
    await new Promise<void>((resolve) => frontServer.listen(unix, resolve));
  }
  function closeFront() {
    frontServer.closeAllConnections();
    frontServer.close();
  }
  await openFront();
  const post = (
    path: string,
    message: object,
    headers: Record<string, string> = asAlice,
  ) =>
    fetch(`${SERVE}${path}`, {
      unix,
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(message),
    });
  const hello = await post("/feed/hello", helloFrame);
  const { csrfToken: token = "" } = (
    (await hello.json()) as { payload: { csrfToken?: string } }
  ).payload;
  const authHeaders = { ...asAlice, Origin: ORIGIN, "X-Jig-Csrf": token };
  const feed = feedOf(host, hub, scratch);
  const dispatchRequest = (
    payload: {
      workId?: string;
      expectedEvidenceRevision?: number;
      idempotencyKey?: string;
    } = {},
    headers: Record<string, string> = authHeaders,
  ) =>
    post(
      "/feed/work/dispatch",
      frame("work.dispatch", {
        workId: WORK_ID,
        expectedEvidenceRevision: 1,
        idempotencyKey: `dispatch-${randomBytes(8).toString("hex")}`,
        ...payload,
      }),
      headers,
    );
  return {
    scratch,
    hub,
    host,
    reads,
    source: sourceRef,
    inTurn,
    feed,
    post,
    token,
    authHeaders,
    dispatchRequest,
    storage,
    async restart() {
      const { port } = new URL(hub.listeners.host.origin);
      closeFront();
      await hub.restart(Number(port));
      await openFront();
    },
    async seedIssue(number = 12, extra: Record<string, unknown> = {}) {
      reads.answer("JigIssue", ({ variables }) =>
        issueAnswer({ number: variables.number, ...extra }),
      );
      const target = JSON.stringify([String(REPO_ID), String(number)]);
      const res = await reads.refresher.refresh({
        partition: PARTITION,
        target,
      });
      expect(res).toMatchObject({ kind: "refreshed" });
      const work = hub.hub.workItem(`issue:${FORGE}:${REPO_ID}:${number}`, [
        String(REPO_ID),
      ]);
      return work?.order?.evidenceRevision ?? work?.item.evidenceRevision ?? 0;
    },
    async [Symbol.asyncDispose]() {
      closeFront();
      reads[Symbol.dispose]();
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

test("direct dispatch is claimed immediately even with the GitHub read budget exhausted", async () => {
  // Capacity of 2: 1 read for JigBase (or JigOpenIssues) + 1 read for JigIssue #12.
  // After seeding, 0 GitHub read budget remains.
  await using env = await openDirectDispatch({ capacity: 2 });
  const baseRead = await env.reads.github.base(REPOSITORY);
  expect(baseRead.ok).toBe(true);
  const rev = await env.seedIssue(12);

  // Confirm the Hub's GitHub read budget is now completely exhausted.
  const spentBase = await env.reads.github.base(REPOSITORY);
  expect(spentBase).toMatchObject({
    ok: false,
    failure: { code: "budget-exhausted" },
  });
  const readsBefore = env.reads.requests.length;

  // Host holds a long poll on its feed.
  const held = env.feed.poll(null, { waitMs: 10_000 });
  const response = await env.dispatchRequest({
    expectedEvidenceRevision: rev,
    idempotencyKey: "dispatch-budget-exhausted",
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    kind: string;
    payload: { requestId: string; state: string };
  };
  expect(body).toMatchObject({
    kind: "request.recorded",
    payload: {
      requestId: expect.stringMatching(/^[a-f0-9]{32}$/),
      state: "applied",
    },
  });

  // Zero GitHub reads were spent on dispatch or waiting.
  expect(env.reads.requests.length).toBe(readsBefore);

  // The host receives the offer immediately and claims it.
  const served = await held;
  expect(served.events).toMatchObject([
    {
      kind: "work.offered",
      payload: {
        offerId: body.payload.requestId,
        workId: WORK_ID,
        repo: REPO,
        actionKind: "pickup",
        target: {
          targetKind: "pickup",
          itemId: "12",
          baseSha: BASE,
          baseBranch: "main",
        },
      },
    },
  ]);
  expect(
    await claim(
      { hub: env.hub, host: env.host, scratch: env.scratch } as never,
      served,
    ),
  ).toMatchObject({ ok: true });
});

test("direct dispatch of a changed issue waits for no background read", async () => {
  await using env = await openDirectDispatch();
  expect((await env.reads.github.base(REPOSITORY)).ok).toBe(true);
  const rev = await env.seedIssue(12);
  await env.hub.hub.recordWebhookDelivery({
    partition: PARTITION,
    target: JSON.stringify([String(REPO_ID), "12"]),
    authenticatedIdentity: "changed-issue",
    bodyDigest: DIGEST,
    receivedAtMs: env.scratch.clock.now(),
  });
  const { scope, refresher } = env.source;
  Object.assign(env.source, {
    scope: {
      check: (...[subject, priority]: Parameters<typeof scope.check>) =>
        priority
          ? scope.check(subject, priority)
          : { kind: "unavailable", cause: "budget-exhausted" },
    },
    refresher: {
      ...refresher,
      refresh: (...read: Parameters<typeof refresher.refresh>) =>
        read[2] === "pickup"
          ? refresher.refresh(...read)
          : { kind: "unread", reason: "budget-exhausted", holdUntilAtMs: null },
    },
  });
  // The first request reads the issue again, which gives it a new revision.
  const first = await env.dispatchRequest({ expectedEvidenceRevision: rev });
  expect(await first.json()).toMatchObject({
    payload: { code: "stale-revision" },
  });
  const work = env.hub.hub.workItem(WORK_ID, [String(REPO_ID)]);
  const next = await env.dispatchRequest({
    expectedEvidenceRevision:
      work?.order?.evidenceRevision ?? work?.item.evidenceRevision ?? 0,
  });
  expect(await next.json()).toMatchObject({ kind: "request.recorded" });
});

test("dispatch without a valid session, Origin, CSRF token or work.operate grant is refused", async () => {
  await using env = await openDirectDispatch();
  const rev = await env.seedIssue(12);

  // Bad Origin / missing CSRF / wrong CSRF -> 403 csrf-failed
  for (const headers of [
    asAlice,
    { ...asAlice, Origin: ORIGIN },
    { ...asAlice, "X-Jig-Csrf": env.token },
    {
      ...asAlice,
      Origin: "https://evil.example.test",
      "X-Jig-Csrf": env.token,
    },
    { ...asAlice, Origin: ORIGIN, "X-Jig-Csrf": "wrong-token" },
  ]) {
    const res = await env.dispatchRequest(
      { expectedEvidenceRevision: rev },
      headers,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      kind: "error",
      payload: { code: "csrf-failed" },
    });
  }

  // Unauthenticated (no Tailscale user) -> 403 from front
  const unauth = await env.dispatchRequest(
    { expectedEvidenceRevision: rev },
    { ...opened, Origin: ORIGIN, "X-Jig-Csrf": env.token },
  );
  expect(unauth.status).toBe(403);

  // Read-only viewer (missing work.operate) -> 403 outside-scope
  await env.hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob@example.com",
    repositories: [REPO],
    capabilities: ["work.read"],
  });
  const bobHello = (await (
    await env.post("/feed/hello", helloFrame, as("bob@example.com"))
  ).json()) as { payload: { csrfToken?: string } };
  const readOnly = await env.dispatchRequest(
    { expectedEvidenceRevision: rev },
    {
      ...as("bob@example.com"),
      Origin: ORIGIN,
      "X-Jig-Csrf": bobHello.payload.csrfToken ?? "",
    },
  );
  expect(readOnly.status).toBe(403);
  expect(await readOnly.json()).toMatchObject({
    kind: "error",
    payload: { code: "outside-scope" },
  });

  // Viewer without grant for this repository -> 404 not-found
  await env.hub.admin.allowViewer({
    ...terms,
    viewer: "front:carol@example.com",
    repositories: ["example-owner/other"],
    capabilities: ["work.read", "work.operate"],
  });
  const carolHello = (await (
    await env.post("/feed/hello", helloFrame, as("carol@example.com"))
  ).json()) as { payload: { csrfToken?: string } };
  const foreignRepo = await env.dispatchRequest(
    { expectedEvidenceRevision: rev },
    {
      ...as("carol@example.com"),
      Origin: ORIGIN,
      "X-Jig-Csrf": carolHello.payload.csrfToken ?? "",
    },
  );
  expect(foreignRepo.status).toBe(404);
  expect(await foreignRepo.json()).toMatchObject({
    kind: "error",
    payload: { code: "not-found" },
  });

  // Bearer token (CLI) on the feed listener cannot call dashboard-only dispatch -> 403 outside-scope
  const issued = await env.post(
    "/feed/tokens/issue",
    issueTokenFrame("cli-dispatch"),
    env.authHeaders,
  );
  expect(issued.status).toBe(200);
  const { token: bearerToken } = (
    (await issued.json()) as { payload: { token: string } }
  ).payload;
  const cliAttempt = await fetch(
    `${env.hub.listeners.feed.origin}/feed/work/dispatch`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify(
        frame("work.dispatch", {
          workId: WORK_ID,
          expectedEvidenceRevision: rev,
          idempotencyKey: "cli-attempt",
        }),
      ),
    },
  );
  expect(cliAttempt.status).toBe(403);
  expect(await cliAttempt.json()).toMatchObject({
    kind: "error",
    payload: { code: "outside-scope" },
  });

  // No offer was recorded by any refused call.
  expect((await env.feed.poll(null)).events).toEqual([]);
});

test("refused dispatches (hold, open blocker, quarantine, already started) produce no offer", async () => {
  // 1. Open blocker
  {
    await using env = await openDirectDispatch();
    await env.seedIssue(11, { state: "OPEN" });
    const rev = await env.seedIssue(12, {
      blockedBy: list([{ number: 11, repository: { databaseId: REPO_ID } }]),
    });
    const res = await env.dispatchRequest({ expectedEvidenceRevision: rev });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      kind: "error",
      payload: { code: "effect-forbidden" },
    });
    expect((await env.feed.poll(null)).events).toEqual([]);
  }

  // 2. jig:hold label
  {
    await using env = await openDirectDispatch();
    const rev = await env.seedIssue(12, {
      labels: list([{ name: "jig:hold" }]),
    });
    const res = await env.dispatchRequest({ expectedEvidenceRevision: rev });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      kind: "error",
      payload: { code: "work-stopped" },
    });
    expect((await env.feed.poll(null)).events).toEqual([]);
  }

  // 3. Hub hold control
  {
    await using env = await openDirectDispatch();
    const rev = await env.seedIssue(12);
    await env.hub.hub.recordWorkControl({
      requestId: "hold-1",
      revision: 1,
      target: WORK_ID,
      action: "hold",
      actor: "operator",
    });
    const res = await env.dispatchRequest({ expectedEvidenceRevision: rev });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      kind: "error",
      payload: { code: "work-stopped" },
    });
    expect((await env.feed.poll(null)).events).toEqual([]);
  }

  // 4. Active recovery quarantine
  {
    await using env = await openDirectDispatch({
      quarantine: true,
      joinHost: false,
    });
    const rev = await env.seedIssue(12);
    const res = await env.dispatchRequest({ expectedEvidenceRevision: rev });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      kind: "error",
      payload: { code: "quarantine-active" },
    });
  }

  // 5. Stale revision
  {
    await using env = await openDirectDispatch();
    const rev = await env.seedIssue(12);
    const res = await env.dispatchRequest({
      expectedEvidenceRevision: rev + 1,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      kind: "error",
      payload: { code: "stale-revision" },
    });
    expect((await env.feed.poll(null)).events).toEqual([]);
  }
});

test("replayed key and two concurrent tabs produce exactly one offer", async () => {
  await using env = await openDirectDispatch();
  const rev = await env.seedIssue(12);

  // Two concurrent requests with DIFFERENT keys (two tabs racing)
  const [first, second] = await Promise.all([
    env.dispatchRequest({
      expectedEvidenceRevision: rev,
      idempotencyKey: "tab-1",
    }),
    env.dispatchRequest({
      expectedEvidenceRevision: rev,
      idempotencyKey: "tab-2",
    }),
  ]);
  const statuses = [first.status, second.status].sort((a, b) => a - b);
  expect(statuses).toEqual([200, 409]);
  const winner = first.status === 200 ? first : second;
  const loser = first.status === 200 ? second : first;
  const winnerBody = (await winner.json()) as {
    payload: { requestId: string; recordedAtMs: number };
  };
  expect(await loser.json()).toMatchObject({
    kind: "error",
    payload: { code: "exclusivity-held" },
  });

  // Replaying the winner's exact key returns the same receipt, still 1 offer.
  const winnerKey = first.status === 200 ? "tab-1" : "tab-2";
  const replay = await env.dispatchRequest({
    expectedEvidenceRevision: rev,
    idempotencyKey: winnerKey,
  });
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({
    kind: "request.recorded",
    payload: {
      requestId: winnerBody.payload.requestId,
      recordedAtMs: winnerBody.payload.recordedAtMs,
    },
  });

  // Reusing the winner's key for a different issue refuses key-reused.
  const reused = await env.dispatchRequest({
    workId: `issue:${FORGE}:${REPO_ID}:13`,
    expectedEvidenceRevision: rev,
    idempotencyKey: winnerKey,
  });
  expect(reused.status).toBe(409);
  expect(await reused.json()).toMatchObject({
    kind: "error",
    payload: { code: "key-reused" },
  });

  // Exactly one offer reached the host feed.
  const served = await env.feed.poll(null);
  expect(served.events).toHaveLength(1);
});

test("a pickup label added by another actor is still offered by the Hub's own read", async () => {
  await using env = await openDirectDispatch();
  env.reads.answer("JigOpenIssues", () =>
    openIssuesAnswer({ 13: "2026-12-20T12:00:00Z" }, undefined, {
      13: [PICKUP_LABEL],
    }),
  );
  env.reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({
      number: variables.number,
      updatedAt: "2026-12-20T12:00:00Z",
      labels: list([{ name: PICKUP_LABEL }]),
    }),
  );
  const lister = createIssueLister({
    forgeId: FORGE,
    storage: env.hub.hub,
    reader: env.reads.github,
    refresher: env.reads.refresher,
    nowMs: env.scratch.clock.now,
    onDefect: (defect) => env.reads.defects.push(defect),
  });
  expect(
    (await lister.list(String(REPO_ID), AbortSignal.timeout(5_000))).read,
  ).toBe(1);
  const pickups = createPickups({
    storage: env.hub.hub,
    clock: { wallMs: env.scratch.clock.now, sleep: async () => "elapsed" },
    source: env.source,
    inTurn: env.inTurn,
    label: PICKUP_LABEL,
    random: randomBytes,
  });
  await pickups.evaluate(AbortSignal.timeout(5_000));
  const served = await env.feed.poll(null);
  expect(served.events).toMatchObject([
    {
      kind: "work.offered",
      payload: {
        workId: `issue:${FORGE}:${REPO_ID}:13`,
        target: { targetKind: "pickup", itemId: "13" },
      },
    },
  ]);
  expect(ISSUE.repo).toBe(REPO);
});

test("direct dispatch selects the single host scoped to the issue's repository when other hosts serve other repos", async () => {
  await using env = await openDirectDispatch();
  const otherHost = openHost(env.scratch, env.hub, "other-host");
  await otherHost.join({
    ...request,
    scope: { ...SCOPE, repositories: ["acme/other"] },
  });
  const rev = await env.seedIssue(12);
  // With several hosts, one that has not asked for its feed gets no offer.
  await env.feed.poll(null);

  const ok = await env.dispatchRequest({ expectedEvidenceRevision: rev });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({
    kind: "request.recorded",
    payload: { state: "applied" },
  });
  const served = await env.feed.poll(null);
  expect(served.events).toHaveLength(1);
});

/** The issue as the Hub reads it again after a webhook. */
async function relabel(
  env: Awaited<ReturnType<typeof openDirectDispatch>>,
  names: readonly string[],
) {
  const delivery = await env.hub.hub.recordWebhookDelivery({
    partition: PARTITION,
    target: JSON.stringify([String(REPO_ID), "12"]),
    authenticatedIdentity: `delivery-${randomBytes(4).toString("hex")}`,
    bodyDigest: DIGEST,
    receivedAtMs: env.scratch.clock.now(),
  });
  expect(delivery.ok).toBe(true);
  await env.seedIssue(12, { labels: list(names.map((name) => ({ name }))) });
}

test("the pickup label Relay adds after a dispatch ends neither the offer nor its attempt", async () => {
  await using env = await openDirectDispatch();
  const rev = await env.seedIssue(12, { labels: list([{ name: "bug" }]) });
  const sent = await env.dispatchRequest({ expectedEvidenceRevision: rev });
  expect(sent.status).toBe(200);

  // The host was busy: the label is read before the offer is claimed.
  await relabel(env, ["bug", PICKUP_LABEL]);
  const served = await env.feed.poll(null);
  expect(served.events).toHaveLength(1);
  const offers = { hub: env.hub, host: env.host, scratch: env.scratch };
  expect(await claim(offers as never, served, LEASE)).toMatchObject({
    ok: true,
  });

  const [event] = served.events;
  if (event?.kind !== "work.offered") throw new Error("nothing was offered");
  const enrollment = env.host.state.current();
  const push = (id: string) => {
    const nowMs = env.scratch.clock.now();
    const effect = {
      effectKind: "git.push" as const,
      workId: WORK_ID,
      attempt: 1,
      target: {
        repo: REPO,
        branch: "jig/issue-12-1",
        expectedHeadSha: null,
        expectedNewHeadSha: "b".repeat(40),
        patchDigest: DIGEST,
        bindingAuthorityGeneration: 1,
      },
    };
    return env.hub.hub.reserveEffect({
      ...effect,
      id,
      hostId: enrollment.hostId,
      boot: enrollment.incarnation,
      grantRevision: enrollment.grantRevision,
      authorityGeneration: 1,
      leaseId: LEASE,
      expectedEvidenceRevision: event.payload.evidenceRevision,
      reservationId: randomBytes(16).toString("hex"),
      effectDigest: canonicalDigest(effect),
      evidenceDeadlineAtMs: nowMs + 50_000,
      nowMs,
    });
  };
  // Any other label still ends the attempt, with the pickup label or without.
  await relabel(env, ["bug", PICKUP_LABEL, "jig:hold"]);
  expect(await push("held")).toMatchObject({ code: "stale-evidence" });
  await relabel(env, [PICKUP_LABEL]);
  expect(await push("changed")).toMatchObject({ code: "stale-evidence" });
  await relabel(env, ["bug", PICKUP_LABEL]);
  expect(await push("labelled")).toMatchObject({ ok: true });
});

test("a base known from an earlier offer is used only for the configured branch", async () => {
  await using env = await openDirectDispatch();
  const rev = await env.seedIssue(12);
  const known = (branch?: string) =>
    env.hub.hub.knownRepoBase(FORGE, String(REPO_ID), branch);
  expect(known("main")).toBeUndefined();
  await env.dispatchRequest({ expectedEvidenceRevision: rev });
  expect(known("main")).toEqual({ baseBranch: "main", baseSha: BASE });
  expect(known("release")).toBeUndefined();
  expect(known()).toBeUndefined();
});

test("with two hosts serving the repository, a dispatch goes to one that is connected", async () => {
  await using env = await openDirectDispatch();
  const second = openHost(env.scratch, env.hub, "second-host");
  await second.join({ ...request, scope: SCOPE });
  const rev = await env.seedIssue(12);
  const away = await env.dispatchRequest({ expectedEvidenceRevision: rev });
  expect(away.status).toBe(503);
  expect(await away.json()).toMatchObject({
    payload: { code: "dependency-unavailable" },
  });

  await env.feed.poll(null);
  const sent = await env.dispatchRequest({ expectedEvidenceRevision: rev });
  expect(sent.status).toBe(200);
  expect((await env.feed.poll(null)).events).toHaveLength(1);
  const other = feedOf(second, env.hub, env.scratch);
  expect((await other.poll(null)).events).toEqual([]);
  const again = await env.dispatchRequest({ expectedEvidenceRevision: rev });
  expect(again.status).toBe(409);
});

const LINEAR_ITEM = "b00757f0-2480-4491-93dc-902ada43d811";
const OTHER_REPO = {
  repositoryId: String(REPO_ID + 1),
  ownerId: REPOSITORY.ownerId,
  owner: "Example-Owner",
  name: "Other",
};

/** Direct dispatch with a team bound to the repository, and a second team bound
 * to one that nobody here has a grant for. The issue comes from the Hub's own
 * Linear reader. */
async function openLinearDispatch(canWrite = true) {
  const env = await openDirectDispatch();
  const partition = trackerPartition(WORKSPACE);
  const target = JSON.stringify([TEAM, LINEAR_ITEM]);
  const workId = `issue:${WORKSPACE}:${TEAM}:${LINEAR_ITEM}`;
  const { scope } = env.source;
  const state = {
    type: "backlog",
    labelWrites: 0,
    boundRepo: String(REPO_ID),
    linearAnswers: true,
  };
  const linearSource = {
    governed: createHarness(),
    key: TRACKER,
    requestId: uniqueRequestId,
    scope: {
      async check() {
        return { kind: "served", authorityGeneration: 1 } as const;
      },
    },
    async transport({ operation }: SourceRequest) {
      if (!state.linearAnswers)
        return { kind: "refused", code: "invalid-reply" } as const;
      const issue = {
        id: LINEAR_ITEM,
        team: { id: TEAM },
        state: { type: state.type },
        trashed: null,
        completedAt: null,
        canceledAt: null,
        labels: {
          nodes: canWrite && state.labelWrites ? [{ id: "team-label" }] : [],
        },
      };
      return success({
        organization: { id: WORKSPACE },
        issue,
        ...(operation === "JigLinearPickupLabel"
          ? {
              issueLabels: list([
                { id: "workspace-label", team: null, isGroup: false },
                { id: "team-label", team: { id: TEAM }, isGroup: false },
              ]),
            }
          : {}),
      });
    },
    async write({ variables }: SourceRequest) {
      expect(variables).toEqual({ issue: LINEAR_ITEM, label: "team-label" });
      state.labelWrites += 1;
      return canWrite
        ? success({ issueAddLabel: { success: true } })
        : ({ kind: "refused", code: "access-missing" } as const);
    },
  };
  Object.assign(env.source, {
    repositories: [REPOSITORY, OTHER_REPO],
    linear: {
      organizationId: WORKSPACE,
      teams: [
        { teamId: TEAM, repository: REPOSITORY },
        { teamId: "team-2", repository: OTHER_REPO },
      ],
      pickupLabel: PICKUP_LABEL,
      inTriage: createLinearTriageCheck(linearSource, WORKSPACE),
      labelIssue: createLinearPickupLabel(
        linearSource,
        WORKSPACE,
        PICKUP_LABEL,
      ),
    },
    scope: {
      async check(
        subject: Parameters<typeof scope.check>[0],
        priority: boolean,
      ) {
        return subject.kind === "tracker"
          ? {
              kind: "served",
              authorityGeneration: 1,
              trackerBinding: {
                targetRepository: {
                  forgeId: FORGE,
                  ownerId: REPOSITORY.ownerId,
                  repoId: state.boundRepo,
                },
                namespaceKey: "ENG",
                namespaceName: "Engineering",
              },
            }
          : scope.check(subject, priority);
      },
    },
  });
  expect((await env.hub.hub.addPartition(partition)).ok).toBe(true);
  return {
    env,
    state,
    workId,
    async seed(type: string, facts: Record<string, unknown> = {}) {
      state.type = type;
      env.scratch.advance(1);
      const issue = linearIssue({
        id: LINEAR_ITEM,
        state: { name: `Our ${type}`, type },
        ...facts,
      });
      env.reads.answer("JigLinearIssue", () => linearAnswer(issue));
      await env.hub.hub.recordWebhookDelivery({
        partition,
        target,
        authenticatedIdentity: `linear-${randomBytes(4).toString("hex")}`,
        bodyDigest: DIGEST,
        receivedAtMs: env.scratch.clock.now(),
      });
      expect(
        await env.reads.refresher.refresh({ partition, target }),
      ).toMatchObject({ kind: "refreshed" });
      const work = env.hub.hub.workItem(workId, [String(REPO_ID)]);
      const revision =
        work?.order?.evidenceRevision ?? work?.item.evidenceRevision;
      if (!revision) throw new Error("Missing Linear evidence");
      return revision;
    },
  };
}

const codeOf = async (response: Response) =>
  ((await response.json()) as { payload: { code?: string } }).payload.code;

test.each([true, false])(
  "a mapped Linear issue has one claimable offer (write permission: %s)",
  async (canWrite) => {
    const { env, state, workId, seed } = await openLinearDispatch(canWrite);
    await using _env = env;
    const payload = {
      workId,
      expectedEvidenceRevision: await seed("backlog"),
      idempotencyKey: "linear-work",
    };
    state.boundRepo = OTHER_REPO.repositoryId;
    expect((await env.dispatchRequest(payload)).status).toBe(404);
    state.boundRepo = String(REPO_ID);
    for (const [type, facts, code] of [
      ["started", {}, "exclusivity-held"],
      [
        "backlog",
        { assignee: { id: "person-2", displayName: "Another operator" } },
        "exclusivity-held",
      ],
      [
        "completed",
        { completedAt: "2026-12-16T10:00:00.000Z" },
        "attempt-closed",
      ],
      ["unstarted", { labels: list([{ name: "jig:hold" }]) }, "work-stopped"],
      ["triage", {}, "effect-forbidden"],
    ] as const) {
      const expectedEvidenceRevision = await seed(type, facts);
      const answer = await env.dispatchRequest({
        ...payload,
        expectedEvidenceRevision,
      });
      expect([type, await codeOf(answer)]).toEqual([type, code]);
    }
    payload.expectedEvidenceRevision = await seed("backlog");
    state.linearAnswers = false;
    expect(await codeOf(await env.dispatchRequest(payload))).toBe(
      "dependency-unavailable",
    );
    state.linearAnswers = true;
    expect(state.labelWrites).toBe(0);
    const response = await env.dispatchRequest(payload);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-jig-linear-pickup-label")).toBe(
      canWrite ? "confirmed" : "unconfirmed",
    );
    const replay = await env.dispatchRequest(payload);
    expect(replay.status).toBe(200);
    expect(state.labelWrites).toBe(1);
    expect(
      (await env.dispatchRequest({ ...payload, idempotencyKey: "second" }))
        .status,
    ).toBe(409);
    // The Hub reads its own label before the host claims.
    if (canWrite)
      await seed("backlog", { labels: list([{ name: PICKUP_LABEL }]) });
    const served = await env.feed.poll(null);
    expect(served.events).toMatchObject([
      { kind: "work.offered", payload: { workId } },
    ]);
    expect(
      await claim(
        { hub: env.hub, host: env.host, scratch: env.scratch } as never,
        served,
      ),
    ).toMatchObject({ ok: true });
  },
);

test("a Linear issue gets one attempt from two people, the Hub's own pickup and a restart", async () => {
  const { env, workId, seed } = await openLinearDispatch();
  await using _env = env;
  await env.hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob@example.com",
    repositories: [REPO],
    capabilities: ["work.read", "work.operate"],
  });
  const asBob = as("bob@example.com");
  const hello = (await (
    await env.post("/feed/hello", helloFrame, asBob)
  ).json()) as { payload: { csrfToken: string } };
  const bob = {
    ...asBob,
    Origin: ORIGIN,
    "X-Jig-Csrf": hello.payload.csrfToken,
  };
  // It has the label already, so the Hub would offer it by itself as well.
  const expectedEvidenceRevision = await seed("unstarted", {
    labels: list([{ name: PICKUP_LABEL }]),
  });
  const press = { workId, expectedEvidenceRevision, idempotencyKey: "press" };
  const pickups = createPickups({
    storage: env.storage,
    clock: { wallMs: env.scratch.clock.now, sleep: async () => "elapsed" },
    source: env.source,
    inTurn: env.inTurn,
    label: PICKUP_LABEL,
    random: randomBytes,
  });
  const [, ...answers] = await Promise.all([
    pickups.evaluate(AbortSignal.timeout(5_000)),
    env.dispatchRequest(press),
    env.dispatchRequest(press),
    env.dispatchRequest({ ...press, idempotencyKey: "again" }),
    env.dispatchRequest(press, bob),
  ]);
  for (const { status } of answers) expect([200, 409]).toContain(status);
  await env.restart();
  const repeated = await Promise.all([
    env.dispatchRequest(press),
    env.dispatchRequest(press, bob),
  ]);
  for (const { status } of repeated) expect([200, 409]).toContain(status);
  const served = await env.feed.poll(null);
  expect(served.events).toHaveLength(1);
  expect(
    await claim(
      { hub: env.hub, host: env.host, scratch: env.scratch } as never,
      served,
    ),
  ).toMatchObject({ ok: true });
  await pickups.evaluate(AbortSignal.timeout(5_000));
  expect(
    (await env.dispatchRequest({ ...press, idempotencyKey: "late" })).status,
  ).toBe(409);
  expect(
    env.hub.hub.workItem(workId, [String(REPO_ID)])?.attempt,
  ).toMatchObject({ number: 1, terminal: null });
});

test("a Linear dispatch reaches no other repository by a forged team, issue or key", async () => {
  const { env, state, workId, seed } = await openLinearDispatch();
  await using _env = env;
  const expectedEvidenceRevision = await seed("backlog");
  for (const forged of [
    `issue:${WORKSPACE}:team-2:${LINEAR_ITEM}`,
    `issue:${WORKSPACE}:team-3:${LINEAR_ITEM}`,
    `issue:workspace-2:${TEAM}:${LINEAR_ITEM}`,
    `issue:${WORKSPACE}:${TEAM}:ENG-42`,
    `issue:${WORKSPACE}:${TEAM}:${LINEAR_ITEM.toUpperCase()}`,
    `issue:${WORKSPACE}:${TEAM}:${LINEAR_ITEM}:x`,
    `pull:${WORKSPACE}:${TEAM}:${LINEAR_ITEM}`,
  ]) {
    const answer = await env.dispatchRequest({
      workId: forged,
      expectedEvidenceRevision,
      idempotencyKey: "forged",
    });
    expect([forged, answer.status < 400]).toEqual([forged, false]);
  }
  expect((await env.feed.poll(null)).events).toEqual([]);
  expect(state.labelWrites).toBe(0);
  const press = { workId, expectedEvidenceRevision, idempotencyKey: "press" };
  expect((await env.dispatchRequest(press)).status).toBe(200);
  // The same key for another issue, and a grant that ended since.
  expect(
    await codeOf(
      await env.dispatchRequest({
        ...press,
        workId: `issue:${FORGE}:${REPO_ID}:12`,
      }),
    ),
  ).toBe("key-reused");
  await env.hub.admin.allowViewer({
    ...terms,
    repositories: ["example-owner/other"],
    capabilities: ["work.read", "work.operate"],
  });
  expect((await env.dispatchRequest(press)).status).toBeGreaterThanOrEqual(400);
});
