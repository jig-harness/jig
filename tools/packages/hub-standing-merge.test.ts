import { expect, test } from "bun:test";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { browser } from "./hub-viewer-requests.ts";
import {
  ISSUE,
  keepIssue,
  openWork,
  PULL,
  storeWork,
} from "./hub-work-fixture.ts";
import {
  EVIDENCE,
  HEAD,
  PROTECTED,
  configuredPublisher,
  firstControl,
  keep,
  newWish,
  publisherPoll,
} from "./hub-merge-fixture.ts";

test("a repository has to opt in to standing merge wishes", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    behind: true,
    whenReady: false,
  });
  expect(await firstControl(hub, headers)).toMatchObject({
    whenReady: "unavailable",
  });
});

for (const [options, reason] of [
  [{ failed: true }, "check-failed"],
  [{ conflict: true }, "conflict"],
  [{ paths: [PROTECTED] }, "protected-paths"],
  [{ head: "d".repeat(40) }, "pushed-by-other"],
  [{ whenReady: false }, "policy-changed"],
  [{ hold: true }, "hold"],
  [{ reviewer: "human" }, "changes-requested"],
  [{ draft: true }, "made-draft"],
  [{ closed: true }, "pull-closed"],
  [{ ref: "release" }, "base-changed"],
] as const) {
  test(`a standing wish ends at ${reason}, even if the next read is ready`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const { headers, signed } = await configuredPublisher(scratch, hub);
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      behind: true,
    });
    const requestId = await newWish(hub, headers, "standing-end", "when-ready");
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      ...options,
    });
    expect((await firstControl(hub, headers)).wish).toMatchObject({
      stage: "ended",
      endReason: reason,
    });
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
    expect((await firstControl(hub, headers)).wish?.endReason).toBe(reason);
    expect(await signed(publisherPoll)).toMatchObject({
      payload: { step: "settled" },
    });
    expect(
      (await signed({ step: "reserve", requestId, evidence: EVIDENCE })).status,
    ).toBeGreaterThanOrEqual(400);
  });
}

test("a bot review waits, but a linked issue closure ends the wish even after reopening", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    behind: true,
  });
  await newWish(hub, headers, "bot-then-close", "when-ready");
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    reviewer: "bot",
  });
  expect(await firstControl(hub, headers)).toMatchObject({
    whenReady: "on",
    waitsFor: ["changes-requested"],
  });
  await keepIssue(hub, ISSUE, scratch.clock.now(), { state: "closed" });
  expect((await firstControl(hub, headers)).wish?.endReason).toBe(
    "issue-closed",
  );
  scratch.advance(10);
  await keepIssue(hub, ISSUE, scratch.clock.now());
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  expect((await firstControl(hub, headers)).wish?.endReason).toBe(
    "issue-closed",
  );
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "settled" },
  });
});

test("a standing wish expires exactly seven days after the request", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    behind: true,
  });
  await newWish(hub, headers, "seven-days", "when-ready");
  scratch.advance(7 * 24 * 60 * 60 * 1000 - 1);
  expect((await firstControl(hub, await browser(hub))).wish?.stage).toBe(
    "waiting",
  );
  scratch.advance(1);
  expect((await firstControl(hub, await browser(hub))).wish?.endReason).toBe(
    "time-limit",
  );
});

for (const state of [
  "confirmed-applied",
  "possibly-sent",
  "reserved",
  "abandoned",
  "confirmed-absent",
] as const) {
  test(`a repair with push state ${state} can only merge after proof of application`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const { headers, signed } = await configuredPublisher(scratch, hub);
    const headBranch = "jig/widget";
    const paths = ["src/widget.ts"];
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), { paths, behind: true, headBranch });
    await newWish(hub, headers, "repair", "when-ready");
    scratch.advance(1);
    const head = "d".repeat(40);
    const consumed = state !== "reserved" && state !== "abandoned";
    const now = scratch.clock.now();
    // Seat the Hub's persisted repair outcome using the same schema the publisher settles.
    storeWork(hub, (db) => {
      db.run(
        "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',41,1,NULL,2,'{}')",
        [PULL],
      );
      db.run(
        `INSERT INTO attempt VALUES ('work',?,1,'host','boot',1,'lease',?,NULL,NULL,'completed',?)`,
        [PULL, now, now],
      );
      db.run(
        `INSERT INTO effect VALUES ('work','push',?,1,?,'git.push',?,'digest',?,?,'{}',?)`,
        [
          PULL,
          consumed ? "f".repeat(32) : null,
          JSON.stringify({
            repo: "sample/widgets",
            branch: headBranch,
            expectedHeadSha: HEAD,
            expectedNewHeadSha: head,
          }),
          now,
          state,
          consumed ? now : null,
        ],
      );
    });
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), { paths, head, headBranch });
    if (state === "confirmed-applied") {
      expect((await firstControl(hub, headers)).wish?.headSha).toBe(head);
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "prepare", target: { headSha: head } },
      });
    } else if (state === "possibly-sent") {
      expect(await firstControl(hub, headers)).toMatchObject({
        whenReady: "on",
        waitsFor: ["jig-working"],
      });
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "idle" },
      });
      storeWork(hub, (db) =>
        db.run(
          "UPDATE effect SET status='confirmed-applied' WHERE reservation='push'",
        ),
      );
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "prepare", target: { headSha: head } },
      });
    } else {
      expect((await firstControl(hub, headers)).wish?.endReason).toBe(
        "pushed-by-other",
      );
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "settled" },
      });
    }
  });
}

test("a switch waits for an existing human gate and ends at a new one", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const nowMs = scratch.clock.now();
  const leaseId = "b".repeat(32);
  const approvalId = "a".repeat(24);
  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',41,1,NULL,2,'{}')",
      [PULL],
    );
    db.run(
      `INSERT INTO attempt VALUES ('work',?,1,'host','boot',1,?,?,NULL,?,NULL,?)`,
      [PULL, leaseId, nowMs + 60_000, JSON.stringify({ approvalId }), nowMs],
    );
  });
  const requestId = await newWish(
    hub,
    headers,
    "existing-human-gate",
    "when-ready",
  );
  expect(await firstControl(hub, headers)).toMatchObject({
    whenReady: "on",
    waitsFor: ["human-gate", "jig-working"],
  });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });

  scratch.advance(1);
  expect(
    await hub.hub.recordWorkResult({
      hostId: "host",
      id: "proposal-2",
      authorityGeneration: 1,
      nowMs: scratch.clock.now(),
      result: {
        workId: PULL,
        attempt: 1,
        leaseId,
        idempotencyKey: "proposal-2",
        resultKind: "proposal",
        outcome: "proposed",
        approvalId: "c".repeat(24),
        evidenceRevision: 41,
        completedAtMs: scratch.clock.now(),
      },
    }),
  ).toMatchObject({ ok: true });
  expect((await firstControl(hub, headers)).wish).toMatchObject({
    requestId,
    stage: "ended",
    endReason: "human-gate",
  });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });
});

test("a Hub stop ends a standing wish as part of the stop decision", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    behind: true,
  });
  await newWish(hub, headers, "stop-switch", "when-ready");
  expect(
    await hub.hub.recordWorkControl({
      requestId: "stop-1",
      revision: 1,
      target: PULL,
      action: "stop",
      actor: "administrator",
    }),
  ).toMatchObject({ ok: true });
  expect((await firstControl(hub, headers)).wish?.endReason).toBe("stop");
  expect(await firstControl(hub, headers)).toMatchObject({
    whenReady: "unavailable",
  });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });
});

for (const action of ["hold", "stop"] as const) {
  test(`a ${action} during a send that never went out ends the switch`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const { headers, signed } = await configuredPublisher(scratch, hub);
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      behind: true,
    });
    const requestId = await newWish(hub, headers, "mid-send", "when-ready");
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
    const evidence = EVIDENCE;
    const ready = await signed({ step: "reserve", requestId, evidence });
    const { reservation } = ready.payload as { reservation: string };
    expect(
      await signed({ step: "consume", requestId, reservation, evidence }),
    ).toMatchObject({ payload: { step: "admitted" } });
    expect(
      await hub.hub.recordWorkControl({
        requestId: "mid-send",
        revision: 1,
        target: PULL,
        action,
        actor: "administrator",
      }),
    ).toMatchObject({ ok: true });
    expect(
      await signed({
        step: "settle",
        requestId,
        reservation,
        outcome: { kind: "not-sent" },
      }),
    ).toMatchObject({ status: 200 });
    expect((await firstControl(hub, headers)).wish).toMatchObject({
      stage: "ended",
      endReason: action,
    });
    scratch.advance(30_000);
    expect(await signed(publisherPoll)).toMatchObject({
      payload: { step: "idle" },
    });
  });
}
