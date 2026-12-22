// Scope: one merge at a time per base branch, and what frees a branch.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { failure } from "../../packages/hub/src/recovery-log/integrity.ts";
import { ask, frame } from "./hub-viewer-requests.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { openWork } from "./hub-work-fixture.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import {
  BASE,
  EVIDENCE,
  keep,
  browserPost,
  show,
  firstControl,
  wish,
  publisherPoll,
  configuredPublisher,
  newWish,
} from "./hub-merge-fixture.ts";

test("an uncertain merge blocks only its base and the next press needs the new comparison", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["widget.ts"], behind: true });
  const standing = await newWish(hub, headers, "oldest-switch", "when-ready");
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["widget.ts"] });
  const add = async (prNumber: number, ref: string, base = BASE) => {
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), {
      prNumber,
      ref,
      base,
      paths: ["widget.ts"],
    });
    const workId = `pull:github.com:1001:${prNumber}`;
    const [control] = (await show(hub, headers, [workId])).items;
    assert(control);
    const added = await browserPost(
      hub,
      headers,
      "wish",
      wish(control.evidenceRevision, {
        workId,
        prNumber,
        expectedBaseRef: ref,
        idempotencyKey: `press-${prNumber}-${base[0]}`,
      }),
    );
    expect(added.status).toBe(200);
    const [current] = (await show(hub, headers, [workId])).items;
    assert(current?.wish);
    return current.wish.requestId;
  };
  const main = await add(8, "main");
  const next = await add(9, "main");
  const release = await add(10, "release");
  const reserve = (requestId: string) =>
    signed({ step: "reserve", requestId, evidence: EVIDENCE });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "prepare", target: { requestId: main } },
  });
  const held = await reserve(main);
  expect(held).toMatchObject({ status: 200, payload: { step: "reserved" } });
  const { reservation } = held.payload as { reservation: string };
  expect((await reserve(next)).status).not.toBe(200);

  expect(
    await signed({
      step: "consume",
      requestId: main,
      evidence: EVIDENCE,
      reservation,
    }),
  ).toMatchObject({ status: 200, payload: { step: "admitted" } });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "verify", target: { requestId: main } },
  });
  expect(
    await signed({ ...publisherPoll, afterRequestId: main }),
  ).toMatchObject({
    payload: { step: "prepare", target: { requestId: release } },
  });
  const differentBase = await reserve(release);
  expect(differentBase).toMatchObject({
    status: 200,
    payload: { step: "reserved" },
  });
  const releaseReservation = (differentBase.payload as { reservation: string })
    .reservation;
  expect(
    await signed({
      step: "consume",
      requestId: release,
      evidence: EVIDENCE,
      reservation: releaseReservation,
    }),
  ).toMatchObject({ status: 200, payload: { step: "admitted" } });
  expect((await reserve(next)).status).not.toBe(200);

  expect(
    (await firstControl(hub, headers)).baseQueue?.entries.map(
      ({ prNumber }) => prNumber,
    ),
  ).toEqual([8, 9, 7]);

  const newBase = "d".repeat(40);
  expect(
    await signed({
      step: "settle",
      requestId: main,
      reservation,
      outcome: { kind: "merged", mergeCommitSha: newBase },
    }),
  ).toMatchObject({ status: 200 });
  // The PR snapshot can still look ready immediately after GitHub settles.
  expect((await reserve(next)).status).not.toBe(200);
  // Even a new press after settlement cannot use the old cached comparison.
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { prNumber: 11, paths: ["widget.ts"] });
  const oldWorkId = "pull:github.com:1001:11";
  const [old] = (await show(hub, headers, [oldWorkId])).items;
  assert(old);
  const stalePress = await browserPost(
    hub,
    headers,
    "wish",
    wish(old.evidenceRevision, {
      workId: oldWorkId,
      prNumber: 11,
      idempotencyKey: "after-settlement-old-base",
    }),
  );
  expect(stalePress.status).toBe(409);
  expect(old.button).toBe("none");
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    prNumber: 9,
    base: newBase,
    paths: ["widget.ts"],
  });
  // A press stays valid until its turn: the new base alone does not end it.
  // It is judged again on that base before it is offered, never before.
  expect((await reserve(next)).status).not.toBe(200);
  const [changed] = (await show(hub, headers, ["pull:github.com:1001:9"]))
    .items;
  expect(changed?.wish).toMatchObject({ stage: "waiting", requestId: next });
  expect(changed?.wish?.endReason).toBeUndefined();
  expect((await reserve(standing)).status).not.toBe(200);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { base: newBase, paths: ["widget.ts"] });
  // Single presses go before a switch on the same base.
  expect(
    await signed({ ...publisherPoll, afterRequestId: release }),
  ).toMatchObject({
    payload: {
      step: "prepare",
      target: { requestId: next, baseSha: newBase },
    },
  });
  expect(await reserve(next)).toMatchObject({ status: 200 });
  expect((await reserve(standing)).status).not.toBe(200);

  // A base reset to the commit that a merge here replaced stays blocked. Any
  // new commit on the branch frees it.
  const twelfth = "pull:github.com:1001:12";
  const buttonAt = async (base: string) => {
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), {
      prNumber: 12,
      base,
      paths: ["widget.ts"],
    });
    return (await show(hub, headers, [twelfth])).items[0];
  };
  expect(await buttonAt(BASE)).toMatchObject({
    button: "none",
    waitsFor: ["evidence"],
  });
  expect((await buttonAt("e".repeat(40)))?.button).toBe("merge");
});

test("a base push withdraws old merge evidence before the next read", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["widget.ts"] });
  await keep(hub, scratch.clock.now(), {
    prNumber: 8,
    ref: "release",
    paths: ["widget.ts"],
  });
  const control = await firstControl(hub, headers);
  expect(control.button).toBe("merge");
  const partition = repoPartition("github.com", "1001");
  const row = async () => {
    const snapshot = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      headers,
      frame("viewer.snapshot", { views: ["work"] }),
    );
    expect(snapshot.status).toBe(200);
    const { rows } = snapshot.payload as unknown as {
      rows: { workId: string }[];
    };
    return rows.find(({ workId }) => workId === "pull:github.com:1001:7");
  };
  expect(await row()).toMatchObject({
    mergeableState: "clean",
    mergeReadiness: "ready",
  });
  const [before] = hub.hub.captureMergeability(partition, "");
  assert(before);
  const delivery = {
    partition,
    target: '["base","main"]',
    authenticatedIdentity: "base-push",
    bodyDigest: `sha256:${"f".repeat(64)}`,
    receivedAtMs: scratch.clock.now(),
    baseMove: { ref: "main", sha: "c".repeat(40) },
    baseOnly: true,
  };
  expect(await hub.hub.recordWebhookDelivery(delivery)).toMatchObject({
    ok: true,
  });
  expect(await row()).toMatchObject({
    mergeableState: "unknown",
    mergeReadiness: "checking",
  });
  const answer = {
    number: 7,
    base: BASE,
    head: "a".repeat(40),
    ref: "main",
    state: "clean",
  };
  expect(
    await hub.hub.recordMergeability(partition, [{ ...before, answer }]),
  ).toMatchObject({ ok: true, changed: false });
  expect(await row()).toMatchObject({
    mergeableState: "unknown",
    mergeReadiness: "checking",
  });
  const after = await firstControl(hub, headers);
  expect(after.button).toBe("none");
  const press = await browserPost(
    hub,
    headers,
    "wish",
    wish(control.evidenceRevision),
  );
  expect(press).toMatchObject({
    status: 409,
    payload: { code: "stale-revision" },
  });
  expect(
    (await show(hub, headers, ["pull:github.com:1001:8"])).items[0]?.button,
  ).toBe("merge");

  const newest = "d".repeat(40);
  expect(
    await hub.hub.recordWebhookDelivery({
      ...delivery,
      authenticatedIdentity: "next-push",
      baseMove: { ref: "main", sha: newest },
    }),
  ).toMatchObject({ ok: true, changed: true });
  const [fresh] = hub.hub.captureMergeability(partition, "");
  assert(fresh);
  expect(
    await hub.hub.recordMergeability(partition, [
      {
        ...fresh,
        answer: { ...answer, base: delivery.baseMove.sha, state: "dirty" },
      },
    ]),
  ).toMatchObject({ ok: true, changed: false });
  expect(await row()).toMatchObject({
    mergeableState: "unknown",
    mergeReadiness: "checking",
  });
  expect(
    await hub.hub.recordMergeability(partition, [
      {
        ...fresh,
        answer: { ...answer, base: newest, state: "dirty" },
      },
    ]),
  ).toMatchObject({ ok: true, changed: true });
  expect(await row()).toMatchObject({
    mergeableState: "dirty",
    mergeReadiness: "blocked",
  });

  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    base: newest,
    paths: ["widget.ts"],
  });
  expect((await firstControl(hub, headers)).button).toBe("merge");
  expect(await hub.hub.recordWebhookDelivery(delivery)).toMatchObject({
    ok: true,
    changed: false,
  });
  expect((await firstControl(hub, headers)).button).toBe("merge");
});

test("a publisher settlement survives a restart before repository invalidation", async () => {
  using scratch = enrollmentScratch();
  const partition = repoPartition("github.com", "1001");
  let interrupt = false;
  await using hub = await openWork(scratch, {
    wrapLog: (log) => ({
      ...log,
      async append(entry) {
        if (interrupt && entry.partition === partition)
          return failure("unavailable");
        return log.append(entry);
      },
    }),
  });
  const { headers, signed } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["widget.ts"] });
  await keep(hub, scratch.clock.now(), { prNumber: 8, paths: ["widget.ts"] });
  const requestId = await newWish(hub, headers, "durable-base-move", "merge");
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "prepare", target: { requestId } },
  });
  const held = await signed({ step: "reserve", requestId, evidence: EVIDENCE });
  expect(held).toMatchObject({ status: 200, payload: { step: "reserved" } });
  const { reservation } = held.payload as { reservation: string };
  expect(
    await signed({
      step: "consume",
      requestId,
      reservation,
      evidence: EVIDENCE,
    }),
  ).toMatchObject({ status: 200, payload: { step: "admitted" } });
  const sha = "d".repeat(40);
  interrupt = true;
  expect(
    await signed({
      step: "settle",
      requestId,
      reservation,
      outcome: { kind: "merged", mergeCommitSha: sha },
    }),
  ).toMatchObject({ status: 503 });
  interrupt = false;
  await hub.restart();
  expect(hub.hub.baseMoveRevision(partition)).toBe(0);
  expect(await hub.hub.reconcilePublishedBaseMoves(partition)).toMatchObject({
    ok: true,
    changed: true,
  });
  expect(
    hub.hub
      .captureMergeability(partition, "")
      .find(({ number }) => number === 8),
  ).toMatchObject({ expected: { ref: "main", sha } });
  expect(await hub.hub.reconcilePublishedBaseMoves(partition)).toMatchObject({
    ok: true,
    changed: false,
  });
});
