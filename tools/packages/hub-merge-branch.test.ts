// Scope: one merge at a time per base branch, and what frees a branch.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { openWork } from "./hub-work-fixture.ts";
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
