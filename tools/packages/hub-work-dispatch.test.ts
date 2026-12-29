// Scope: direct dashboard dispatch (`OP-VIEW-21`, POST /feed/work/dispatch)
// through the trusted front to the Hub, its host feed and claim, its
// idempotency, its refusal classes, and coexistence with label-based pickup.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createIssueLister } from "../../packages/hub/src/intake/index.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { canonicalDigest } from "../../packages/protocol/src/effect-journal.ts";
import { openHost, ORIGIN, request } from "./hub-enrollment-fixture.ts";
import { BASE, FORGE, REPO_ID } from "./hub-intake-fixture.ts";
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
  issueAnswer,
  list,
  openIssuesAnswer,
  PULL,
  pullAnswer,
  REFRESHED,
  refused,
  REPOSITORY,
} from "./hub-read-fixture.ts";
import {
  frame,
  issue as issueTokenFrame,
  terms,
} from "./hub-viewer-requests.ts";
import {
  PARTITION,
  as,
  asAlice,
  PICKUP_LABEL,
  DIGEST,
  opened,
  helloFrame,
  openDirectDispatch,
} from "./hub-dispatch-fixture.ts";
import { show } from "./hub-takeover-fixture.ts";

test("direct dispatch waits when the base provider policy cannot be refreshed", async () => {
  // Capacity of 2: one read for JigBase and one for JigIssue.
  await using env = await openDirectDispatch({ capacity: 2 });
  expect((await env.reads.github.base(REPOSITORY)).ok).toBe(true);
  const rev = await env.seedIssue(12);
  expect(await env.reads.github.base(REPOSITORY)).toMatchObject({
    ok: false,
    failure: { code: "budget-exhausted" },
  });
  const readsBefore = env.reads.requests.length;
  const response = await env.dispatchRequest({
    expectedEvidenceRevision: rev,
    idempotencyKey: "dispatch-budget-exhausted",
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    payload: { code: "dependency-unavailable" },
  });
  expect((await env.feed.poll(null)).events).toEqual([]);
  expect(env.reads.requests.length).toBe(readsBefore);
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
      payload: {
        code: "work-stopped",
        reason: expect.stringContaining(
          "jig hub work release --hold. If the hold comes from related work, release it there.",
        ),
      },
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

// The second one folds to the label only outside ASCII (the Kelvin sign for k).
test.each([PICKUP_LABEL.toUpperCase(), PICKUP_LABEL.replace("k", "\u212a")])(
  "the pickup label added after dispatch as %s still matches the offer",
  async (added) => {
    await using env = await openDirectDispatch();
    const rev = await env.seedIssue(12, { labels: list([{ name: "bug" }]) });
    const sent = await env.dispatchRequest({ expectedEvidenceRevision: rev });
    expect(sent.status).toBe(200);

    await relabel(env, ["bug", added]);
    const served = await env.feed.poll(null);
    expect(served.events).toHaveLength(1);
    const offers = { hub: env.hub, host: env.host, scratch: env.scratch };
    expect(await claim(offers as never, served, LEASE)).toMatchObject({
      ok: true,
    });
  },
);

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

test("a dashboard dispatch names the pull request in the way and reads a changed one again", async () => {
  await using env = await openDirectDispatch();
  expect((await env.reads.github.base(REPOSITORY)).ok).toBe(true);
  expect((await env.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  await env.seedIssue(12);
  const closes = {
    closingIssuesReferences: list([
      { number: 12, repository: { databaseId: REPO_ID } },
    ]),
  };
  env.reads.answer("JigPull", () => pullAnswer(closes));
  expect(await env.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  const revision = () => {
    const work = env.hub.hub.workItem(WORK_ID, [String(REPO_ID)]);
    return work?.order?.evidenceRevision ?? work?.item.evidenceRevision ?? 0;
  };
  const open = await env.dispatchRequest({
    expectedEvidenceRevision: revision(),
    idempotencyKey: "dispatch-pull-open",
  });
  expect(await open.json()).toMatchObject({
    payload: { reason: expect.stringContaining(`${REPO}#7 is open`) },
  });
  expect((await env.feed.poll(null)).events).toEqual([]);
  // Closed unmerged; only a webhook has said so. The dispatch reads it first.
  env.scratch.advance(1_000);
  await env.hub.hub.recordWebhookDelivery({
    ...PULL,
    authenticatedIdentity: "pull-closed",
    bodyDigest: DIGEST,
    receivedAtMs: env.scratch.clock.now(),
  });
  show(env.reads, { more: { ...closes, state: "CLOSED" } });
  const freed = await env.dispatchRequest({
    expectedEvidenceRevision: revision(),
    idempotencyKey: "dispatch-pull-closed",
  });
  expect(await freed.json()).toMatchObject({ kind: "request.recorded" });
});

test("a dashboard dispatch says which pull request could not be read whole, also when it is repeated", async () => {
  await using env = await openDirectDispatch();
  expect((await env.reads.github.base(REPOSITORY)).ok).toBe(true);
  expect((await env.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  env.reads.answer("JigPull", () => refused("access-missing"));
  await env.hub.hub.recordWebhookDelivery({
    ...PULL,
    authenticatedIdentity: "pull-opened",
    bodyDigest: DIGEST,
    receivedAtMs: env.scratch.clock.now(),
  });
  await env.reads.refresher.refresh(PULL);
  env.scratch.advance(1);
  const expectedEvidenceRevision = await env.seedIssue(12, {
    closedByPullRequestsReferences: list([null]),
  });
  const asked = { expectedEvidenceRevision, idempotencyKey: "past-unread" };
  for (const _time of ["first", "repeated"]) {
    const response = await env.dispatchRequest(asked);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-jig-unread-pulls")).toContain(`${REPO}#7`);
  }
  const served = await env.feed.poll(null);
  expect(served.events).toHaveLength(1);
  expect(await claim(env, served)).toMatchObject({ ok: true });
});

test("a dashboard dispatch past an unread pull request is refused when its own read finds the issue changed", async () => {
  await using env = await openDirectDispatch();
  expect((await env.reads.github.base(REPOSITORY)).ok).toBe(true);
  expect((await env.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  env.reads.answer("JigPull", () => refused("access-missing"));
  await env.reads.refresher.refresh(PULL);
  env.scratch.advance(1);
  const own = { closedByPullRequestsReferences: list([null]) };
  const expectedEvidenceRevision = await env.seedIssue(12, own);
  env.reads.answer("JigIssue", () =>
    issueAnswer({
      ...own,
      title: "Another task",
      updatedAt: "2026-12-16T12:00:00Z",
    }),
  );
  const response = await env.dispatchRequest({
    expectedEvidenceRevision,
    idempotencyKey: "changed-meanwhile",
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    payload: { code: "stale-revision" },
  });
  expect((await env.feed.poll(null)).events).toEqual([]);
});
