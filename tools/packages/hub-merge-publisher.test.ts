import { PULL_READINESS_QUERY } from "../../packages/protocol/src/merge-readiness.ts";
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { mergeGithub } from "../../packages/dispatcher/src/publisher/merge-github.ts";
import { sendMergeTick } from "../../packages/dispatcher/src/publisher/merge-send.ts";
import type {
  PublisherMergeRequest,
  PublisherMergeReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import {
  enrollmentScratch,
  openHost,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import {
  DAY,
  manifestOf,
  releaseKey,
  revocationOf,
  stepsBetween,
  transitionOf,
} from "./rolling-upgrade/files-fixture.ts";
import {
  installed,
  next,
  old,
  operator,
} from "./rolling-upgrade/hub-fixture.ts";
import {
  ask,
  browser,
  frame,
  holdNamed,
  terms,
} from "./hub-viewer-requests.ts";
import { ISSUE, openWork, PULL, storeWork } from "./hub-work-fixture.ts";
import {
  HEAD,
  BASE,
  EVIDENCE,
  mergeTerms,
  keep,
  browserPost,
  show,
  firstControl,
  wish,
  publisherPoll,
  configuredPublisher,
  newWish,
} from "./hub-merge-fixture.ts";

test("withdrawal and signed consumption serialize, and admission cannot replay", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  for (let turn = 0; turn < 12; turn++) {
    const requestId = await newWish(hub, headers, `race-${turn}`);
    const value = await signed({
      step: "reserve",
      requestId,
      evidence: EVIDENCE,
    });
    expect(value).toMatchObject({ status: 200, payload: { step: "reserved" } });
    const { reservation } = value.payload as { reservation: string };
    const consume = () =>
      signed({ step: "consume", requestId, evidence: EVIDENCE, reservation });
    const withdraw = () =>
      browserPost(hub, headers, "withdraw", {
        workId: PULL,
        requestId,
        idempotencyKey: `withdraw-${turn}`,
      });
    const order = turn % 2 === 0;
    const [first, second] = await Promise.all(
      order ? [consume(), withdraw()] : [withdraw(), consume()],
    );
    const [sent, pulled] = order ? [first, second] : [second, first];
    expect(
      [sent.status, pulled.status].filter((status) => status === 200),
    ).toHaveLength(1);
    expect((await consume()).status).not.toBe(200);
    if (sent.status === 200) {
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "verify", reservation },
      });
      expect(
        await signed({
          step: "settle",
          requestId,
          reservation,
          outcome: { kind: "refused" },
        }),
      ).toMatchObject({ status: 200 });
    }
  }
});

test("a revoked package sends no merge", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const requestId = await newWish(hub, headers, "revoked");
  const reserve = { step: "reserve", requestId, evidence: EVIDENCE } as const;
  const { payload } = await signed(reserve);
  const { reservation } = payload as { reservation: string };
  const consume = { ...reserve, step: "consume", reservation } as const;
  const release = releaseKey();
  const hubDigest = `sha256:${"b".repeat(64)}`;
  expect(
    await hub.hub.addRolloutFiles({
      files: [
        release.revocation(revocationOf(1, { componentDigests: [hubDigest] })),
      ],
      hubDigest,
      trust: { roots: [release.root], revocationMaxAgeMs: 1 },
      actor: "operator",
    }),
  ).toMatchObject({ ok: true });
  expect(await signed(consume)).toMatchObject({
    status: 426,
    payload: { code: "version-incompatible" },
  });
  expect(await signed(publisherPoll)).toMatchObject({ status: 200 });
});

test("no merge begins while the Hub is being replaced, and one under way goes on", async () => {
  using scratch = enrollmentScratch();
  const release = releaseKey();
  const trust = { roots: [release.root], revocationMaxAgeMs: DAY };
  await using hub = await openWork(scratch, {
    rollout: () => ({
      trust,
      hubDigest: old.hub,
      cleanStop: true,
      compatible: new Set([old.dispatcher]),
    }),
  });
  const { headers, signed, enrollment } = await configuredPublisher(
    scratch,
    hub,
  );
  const [source, target] = [old, next].map((packages, at) =>
    manifestOf(packages, at + 1, HUB_SCHEMA_VERSION),
  );
  assert(source && target);
  const transition = transitionOf(
    source,
    target,
    stepsBetween(old, next, [HUB_SCHEMA_VERSION]),
  );
  const ok = { ok: true };
  expect(
    await hub.hub.addRolloutFiles({
      ...{ ...operator, trust, hubDigest: old.hub },
      files: [
        release.manifest(source),
        release.manifest(target),
        release.freshness([]),
        release.transition(transition),
      ],
    }),
  ).toMatchObject(ok);
  expect(
    await signedBy(enrollment, hub.pin, scratch.clock, "/v1/hello", {
      kind: "host.hello",
      v: 2,
      id: "hello",
      payload: {
        hostMode: "dispatcher",
        packageDigest: old.dispatcher,
        protocolVersions: [1],
        capabilities: [],
        ownerEligible: false,
        installed: installed(old),
      },
    })(),
  ).toMatchObject({ status: 200 });
  expect(
    await hub.hub.startRollout({
      ...{ ...operator, trust, maxUnavailable: 1, approvedForMs: DAY },
      transitionId: transition.transitionId,
    }),
  ).toMatchObject(ok);
  const prepare = (handoverId: string) =>
    hub.hub.prepareHandover({
      ...{ ...operator, trust, handoverId },
      toStep: "writer",
    });
  const requestId = await newWish(hub, headers, "handover");
  const reserve = { step: "reserve", requestId, evidence: EVIDENCE } as const;
  expect(await prepare("first")).toMatchObject(ok);
  expect(await signed(reserve)).toMatchObject({ status: 426 });
  expect(await hub.hub.abortHandover(operator)).toMatchObject(ok);
  const openOf = (named: string) =>
    hub.hub
      .rolloutSnapshot()
      ?.fleet.find((host) => host.enrollment.hostId === named)?.open;
  const open = () => openOf(enrollment.hostId);
  expect(open()).toBe(0);
  // A host that sends a merge is not free to change its packages. One that did
  // not get to it in time sends nothing.
  await signed(reserve);
  expect(open()).toBe(1);
  scratch.advance(30_000);
  expect(open()).toBe(0);
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  await signed(publisherPoll);
  const { payload } = await signed(reserve);
  const { reservation } = payload as { reservation: string };
  expect(open()).toBe(1);
  expect(await prepare("second")).toMatchObject(ok);
  expect(
    await signed({ ...reserve, step: "consume", reservation }),
  ).toMatchObject({ status: 200 });
  const { hostId } = await openHost(scratch, hub, "second").join();
  expect([open(), openOf(hostId)]).toEqual([1, 0]);
  await signed({
    step: "settle",
    requestId,
    reservation,
    outcome: { kind: "merged", mergeCommitSha: "c".repeat(40) },
  });
  expect(open()).toBe(0);
});

for (const lose of ["consume", "send"] as const) {
  test(`an unanswered ${lose} only enters read-back`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const { headers, signed } = await configuredPublisher(scratch, hub);
    const signal = new AbortController().signal;
    const requestId = await newWish(hub, headers, `lost-${lose}`);
    let loseAnswer = true;
    const ask = async (payload: PublisherMergeRequest["payload"]) => {
      const result = await signed(payload);
      if (lose === "consume" && loseAnswer && payload.step === "consume")
        throw new Error("signed reply lost");
      expect(result.status).toBe(200);
      return result.payload as PublisherMergeReply["payload"];
    };
    let sends = 0;
    const forge = {
      inspect: async () =>
        ({
          kind: "ready",
          evidence: EVIDENCE,
          method: "merge",
          allowed: { merge: true, squash: true },
        }) as const,
      send: async (target: {
        headSha: string;
        requestId: string;
        forgeLogin: string;
      }) => {
        expect(target).toMatchObject({
          headSha: HEAD,
          requestId,
          forgeLogin: "alice-github",
        });
        sends++;
        return undefined;
      },
      observe: async () =>
        loseAnswer
          ? undefined
          : lose === "consume"
            ? ({ kind: "contradicted" } as const)
            : ({ kind: "merged", mergeCommitSha: "c".repeat(40) } as const),
    };
    const tick = () => sendMergeTick(forge, ask, publisherPoll, signal);
    if (lose === "consume")
      await expect(tick()).rejects.toThrow("signed reply lost");
    else await tick();
    expect((await firstControl(hub, headers)).wish?.stage).toBe("verifying");
    await hub.restart();
    await tick();
    expect(sends).toBe(lose === "send" ? 1 : 0);
    loseAnswer = false;
    await tick();
    expect((await firstControl(hub, headers)).wish?.stage).toBe(
      lose === "send" ? "merged" : "needs-person",
    );
    if (lose === "consume") {
      expect(
        await hub.admin.acknowledgeMergeContradiction(
          requestId,
          "operator",
          "checked the GitHub merge",
        ),
      ).toEqual({ requestId, acknowledged: true });
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "idle" },
      });
    }
  });
}

test("a host that slept after the consumption does not send when it wakes", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  await newWish(hub, headers, "slept");
  // The monotonic clock stands still while the machine sleeps; the wall clock does not.
  let wall = 1_000_000;
  let reads = 0;
  let sends = 0;
  const forge = {
    inspect: async () => {
      if (++reads === 2) wall += 15 * 60_000;
      return {
        kind: "ready",
        evidence: EVIDENCE,
        method: "merge",
        allowed: { merge: true, squash: true },
      } as const;
    },
    send: async () => {
      sends++;
      return undefined;
    },
    observe: async () => undefined,
  };
  const ask = async (payload: PublisherMergeRequest["payload"]) =>
    (await signed(payload)).payload as PublisherMergeReply["payload"];
  await sendMergeTick(
    forge,
    ask,
    publisherPoll,
    new AbortController().signal,
    () => undefined,
    () => wall,
  );
  expect(reads).toBe(2);
  expect(sends).toBe(0);
  expect((await firstControl(hub, headers)).wish?.stage).not.toBe("verifying");
});

test("an administrator ends a send that GitHub never confirmed, and the person can press again", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const requestId = await newWish(hub, headers, "never-arrived");
  const ready = await signed({
    step: "reserve",
    requestId,
    evidence: EVIDENCE,
  });
  const { reservation } = ready.payload as { reservation: string };
  expect(
    await signed({
      step: "consume",
      requestId,
      reservation,
      evidence: EVIDENCE,
    }),
  ).toMatchObject({ payload: { step: "admitted" } });
  const end = () =>
    hub.admin.acknowledgeMergeContradiction(
      requestId,
      "operator",
      "GitHub shows the pull request open",
    );
  // The host could still be sending it.
  scratch.advance(60_000);
  await expect(end()).rejects.toThrow("does not permit this");
  expect((await firstControl(hub, headers)).wish?.stage).toBe("verifying");
  scratch.advance(10 * 60_000);
  await hub.restart();
  expect(await end()).toEqual({ requestId, acknowledged: true });
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });
  expect((await firstControl(hub, headers)).wish).toMatchObject({
    stage: "ended",
    endReason: "forge-refused",
  });
  const again = await newWish(hub, headers, "pressed-again");
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "prepare", target: { requestId: again } },
  });
});

test("consumption rechecks authority and fresh comparison evidence", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const requestId = await newWish(hub, headers, "changed");
  const ready = await signed({
    step: "reserve",
    requestId,
    evidence: EVIDENCE,
  });
  expect(ready.status).toBe(200);
  const { reservation } = ready.payload as { reservation: string };
  expect(
    await signed({
      step: "consume",
      requestId,
      reservation,
      evidence: `sha256:${"c".repeat(64)}`,
    }),
  ).toMatchObject({ status: 409, payload: { code: "stale-revision" } });
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    hold: true,
  });
  const consume = () =>
    signed({ step: "consume", requestId, reservation, evidence: EVIDENCE });
  expect(await consume()).toMatchObject({
    status: 409,
    payload: { code: "stale-revision" },
  });
  await openHost(scratch, hub, "second-host").join();
  expect(await consume()).toMatchObject({
    payload: { code: "effect-forbidden" },
  });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });
});

test("a definitive forge refusal ends a standing wish after one send", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    behind: true,
  });
  const requestId = await newWish(hub, headers, "run-refused", "when-ready");
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  const ready = await signed({
    step: "reserve",
    requestId,
    evidence: EVIDENCE,
  });
  expect(ready.status).toBe(200);
  const { reservation } = ready.payload as { reservation: string };
  expect(
    await signed({
      step: "consume",
      requestId,
      reservation,
      evidence: EVIDENCE,
    }),
  ).toMatchObject({ status: 200, payload: { step: "admitted" } });
  expect(
    await signed({
      step: "settle",
      requestId,
      reservation,
      outcome: { kind: "refused" },
    }),
  ).toMatchObject({ status: 200 });
  expect((await firstControl(hub, headers)).wish).toMatchObject({
    stage: "ended",
    endReason: "forge-refused",
  });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });
});

test("the publisher does not consume after the requester loses their grant", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const requestId = await newWish(hub, headers, "revoked-grant");
  const ready = await signed({
    step: "reserve",
    requestId,
    evidence: EVIDENCE,
  });
  expect(ready.status).toBe(200);
  const { reservation } = ready.payload as { reservation: string };
  const consume = () =>
    signed({ step: "consume", requestId, reservation, evidence: EVIDENCE });
  const bob = "front:bob@example.com";
  await hub.admin.allowViewer({
    ...mergeTerms,
    viewer: bob,
    forgeLogin: "bob-github",
  });
  expect(await consume()).toMatchObject({
    payload: { code: "effect-forbidden" },
  });
  await hub.admin.revokeViewer({ actor: "operator", viewer: bob });
  await hub.admin.revokeViewer({ actor: "operator", viewer: terms.viewer });
  expect(await consume()).toMatchObject({
    status: 200,
    payload: { step: "settled" },
  });
  expect(await consume()).toMatchObject({
    payload: { code: "effect-forbidden" },
  });
});

const MOVES = [
  ["another head", { head: "c".repeat(40) }, "head-moved"],
  ["another base branch", { ref: "release" }, "base-changed"],
  ["a hold label", { hold: true }, "hold"],
] as const;

for (const [name, move, endReason] of MOVES)
  test(`${name} ends a wish for good, also once it is undone`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch, {
      merge: { readiness: () => ({ identityReady: true }) },
    });
    await hub.admin.allowViewer(mergeTerms);
    const paths = ["src/widget.ts"];
    await keep(hub, scratch.clock.now(), { paths });
    const row = await firstControl(hub, await browser(hub));
    expect(
      await browserPost(
        hub,
        await browser(hub),
        "wish",
        wish(row.evidenceRevision),
      ),
    ).toMatchObject({ status: 200 });
    scratch.advance(1_000);
    await keep(hub, scratch.clock.now(), { paths });
    expect((await firstControl(hub, await browser(hub))).wish?.stage).toBe(
      "waiting",
    );
    scratch.advance(1_000);
    await keep(hub, scratch.clock.now(), { paths, ...move });
    const ended = { stage: "ended", endReason };
    expect((await firstControl(hub, await browser(hub))).wish).toMatchObject(
      ended,
    );
    scratch.advance(1_000);
    await keep(hub, scratch.clock.now(), { paths });
    await hub.restart();
    const undone = await firstControl(hub, await browser(hub));
    expect(undone.wish).toMatchObject(ended);
    expect(
      await browserPost(
        hub,
        await browser(hub),
        "wish",
        wish(undone.evidenceRevision, { idempotencyKey: "wish-2" }),
      ),
    ).toMatchObject({ status: 200 });
  });

test("a hold the Hub records ends the wish, and lifting it does not revive it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch, {
    merge: { readiness: () => ({ identityReady: true }) },
  });
  storeWork(hub, (db) =>
    db.run(
      "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',41,1,NULL,2,'{}')",
      [ISSUE],
    ),
  );
  await hub.admin.allowViewer({
    ...mergeTerms,
    capabilities: ["work.read", "work.merge", "work.operate"],
  });
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  const headers = await browser(hub);
  const row = await firstControl(hub, headers);
  expect(
    await browserPost(
      hub,
      headers,
      "wish",
      wish(row.evidenceRevision, { workId: ISSUE }),
    ),
  ).toMatchObject({ status: 200 });
  expect(
    await hub.hub.recordWorkControl({
      requestId: "hold-1",
      revision: 1,
      target: ISSUE,
      action: "hold",
      actor: "administrator",
    }),
  ).toMatchObject({ ok: true });
  const ended = { stage: "ended", endReason: "hold" };
  expect((await show(hub, headers, [ISSUE])).items[0]?.wish).toMatchObject(
    ended,
  );
  // The page lifts it with the revision that this answer gives.
  const [release] =
    (await show(hub, headers, [ISSUE])).items[0]?.releases ?? [];
  assert(release);
  expect(
    await ask(
      hub,
      "feed",
      "/feed/requests/release",
      headers,
      frame("work.release", {
        workId: release.workId,
        idempotencyKey: "release-1",
        expectedEvidenceRevision: release.evidenceRevision,
        holdId: holdNamed("hold-1"),
      }),
    ),
  ).toMatchObject({ status: 200 });
  const [lifted] = (await show(hub, headers, [ISSUE])).items;
  expect(lifted).toMatchObject({ button: "merge", wish: ended });
});

test("of two wishes at once one is recorded, and a withdrawal ends it once", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch, {
    merge: { readiness: () => ({ identityReady: true }) },
  });
  await hub.admin.allowViewer(mergeTerms);
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  const headers = await browser(hub);
  const row = await firstControl(hub, headers);
  const press = (idempotencyKey: string) =>
    browserPost(
      hub,
      headers,
      "wish",
      wish(row.evidenceRevision, { idempotencyKey }),
    );
  const both = await Promise.all([press("one"), press("two")]);
  expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
  const requestId = (await firstControl(hub, headers)).wish?.requestId;
  const [, next] = await Promise.all([
    browserPost(hub, headers, "withdraw", {
      workId: PULL,
      requestId,
      idempotencyKey: "withdraw",
    }),
    press("three"),
  ]);
  const last = (await firstControl(hub, headers)).wish;
  expect(last).toMatchObject(
    next.status === 200
      ? { stage: "waiting" }
      : { requestId, stage: "ended", endReason: "withdrawn" },
  );
  scratch.advance(3_600_000);
  expect((await show(hub, await browser(hub))).items[0]?.wish).toMatchObject({
    stage: "ended",
    endReason: next.status === 200 ? "time-limit" : "withdrawn",
  });
});

test("the governed parser and real publisher bind the same forge snapshot", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const connection = {
    nodes: [],
    pageInfo: { hasNextPage: false, endCursor: null },
  };
  const policy = {
    oid: BASE,
    __typename: "Blob",
    isTruncated: false,
    text: "pull_requests:\n  merge:\n    check: none\n",
  };
  const clean = {
    number: 7,
    state: "OPEN",
    headRefOid: HEAD,
    baseRefName: "main",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    labels: connection,
    reviewThreads: { ...connection, totalCount: 0 },
    baseRef: { target: { oid: BASE, file: { object: policy } } },
    headRef: { target: { oid: HEAD, statusCheckRollup: null } },
  };
  // The publisher's fixture keeps the earlier query response, without the tree.
  const target = { ...clean.headRef.target, tree: { oid: "c".repeat(40) } };
  const governed = {
    ...clean,
    ...(PULL_READINESS_QUERY.includes("headTreeRef:")
      ? { headTreeRef: { target } }
      : { headRef: { target } }),
  };
  const { headers, signed } = await configuredPublisher(scratch, hub, [
    governed,
    policy,
  ]);
  const requestId = await newWish(hub, headers, "forge-comparison");
  let labels = clean.labels as {
    readonly pageInfo: object;
    readonly nodes: readonly object[];
  };
  let put = 0;
  const forge = mergeGithub({
    api: "https://forge.example.test",
    token: () => "fake",
    identity: "publisher",
    fetch: (async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        put++;
        return Response.json({}, { status: 405 });
      }
      if (url.endsWith("/permission"))
        return Response.json({ permission: "write" });
      if (url.includes("/rules/branches/")) return Response.json([]);
      return Response.json({
        data: {
          repository: {
            databaseId: 1001,
            nameWithOwner: "sample/widgets",
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            pullRequest: { ...clean, labels },
          },
        },
      });
    }) as typeof fetch,
  });
  const ask = async (payload: PublisherMergeRequest["payload"]) =>
    (await signed(payload)).payload as PublisherMergeReply["payload"];
  const tick = () =>
    sendMergeTick(forge, ask, publisherPoll, new AbortController().signal);
  labels = { ...connection, nodes: [{ name: "requires-attention" }] };
  await tick();
  expect(put).toBe(0);
  expect((await firstControl(hub, headers)).wish?.stage).toBe("waiting");
  labels = clean.labels;
  await tick();
  expect(put).toBe(1);
  expect((await firstControl(hub, headers)).wish).toMatchObject({
    requestId,
    endReason: "forge-refused",
  });
});

test("a later ready switch gets the next bounded publisher page", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  for (let number = 7; number <= 58; number++) {
    scratch.advance(1_000);
    await keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      prNumber: number,
      behind: true,
    });
    const workId = `pull:github.com:1001:${number}`;
    const [control] = (await show(hub, headers, [workId])).items;
    assert(control);
    const added = await browserPost(
      hub,
      headers,
      "wish",
      wish(control.evidenceRevision, {
        workId,
        prNumber: number,
        idempotencyKey: `page-wish-${number}`,
        mode: "when-ready",
      }),
    );
    expect(added.status).toBe(200);
  }
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    prNumber: 57,
  });
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    prNumber: 58,
  });
  const first = await signed(publisherPoll);
  expect(first).toMatchObject({
    payload: { step: "idle", nextRequestId: expect.any(String) },
  });
  const { nextRequestId } = first.payload as { nextRequestId: string };
  const offered = await signed({
    ...publisherPoll,
    afterRequestId: nextRequestId,
  });
  expect(offered).toMatchObject({
    payload: { step: "prepare", target: { prNumber: 57 } },
  });
  const { target } = offered.payload as { target: { requestId: string } };
  expect(
    await signed({ ...publisherPoll, afterRequestId: target.requestId }),
  ).toMatchObject({
    payload: { step: "prepare", target: { prNumber: 58 } },
  });
  // End enough of the earlier comparisons to cross a queue page.
  for (let number = 7; number <= 40; number++) {
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      prNumber: number,
      head: "d".repeat(40),
    });
  }
  const [detail] = (await show(hub, headers, ["pull:github.com:1001:57"]))
    .items;
  expect(detail?.baseQueue).toMatchObject({ more: false });
  expect(detail?.baseQueue?.entries.map(({ prNumber }) => prNumber)).toEqual(
    Array.from({ length: 18 }, (_, index) => 41 + index),
  );
});
