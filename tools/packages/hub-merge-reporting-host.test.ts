// Scope: dashboard merges with two dispatcher hosts, one of which sends no
// merges and only reports that its agents are kept from the dashboard.
import { expect, test } from "bun:test";
import type { PublisherMergeRequest } from "../../packages/protocol/src/contract/entry.ts";
import {
  enrollmentScratch,
  openHost,
  ORIGIN,
  type Scratch,
  signedBy,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  DESKTOP,
  EVIDENCE,
  firstControl,
  keep,
  mergeTerms,
  newWish,
  publisherPoll,
} from "./hub-merge-fixture.ts";
import { browser } from "./hub-viewer-requests.ts";
import { openWork } from "./hub-work-fixture.ts";

type Payload = PublisherMergeRequest["payload"];
type Enrollment = Awaited<ReturnType<ReturnType<typeof openHost>["join"]>>;

const sending = { ...publisherPoll, identity: "app" } as const;
const report = {
  step: "report",
  isolated: true,
  dashboardOrigin: ORIGIN,
} as const;

function signer(scratch: Scratch, hub: TestHub, enrollment: Enrollment) {
  let next = 0;
  return (payload: Payload) =>
    signedBy(enrollment, hub.pin, scratch.clock, "/v1/merge/send", {
      kind: "merge.send",
      v: 1,
      id: `${enrollment.hostId}-${++next}`,
      payload,
    })();
}

/** Two enrolled dispatcher hosts with nothing reported yet. */
async function twoHosts(scratch: Scratch, hub: TestHub) {
  const quiet = openHost(scratch, hub, "reporter");
  const sender = signer(scratch, hub, await openHost(scratch, hub).join());
  const reporter = signer(scratch, hub, await quiet.join());
  await hub.admin.allowViewer(mergeTerms);
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  const headers = { ...(await browser(hub)), ...DESKTOP };
  const button = async () => (await firstControl(hub, headers)).button;
  return { sender, reporter, quiet, headers, button };
}

test("with one sending host and one that only reports, the merge is offered and only the sender gets it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { sender, reporter, headers, button } = await twoHosts(scratch, hub);
  expect(await sender(sending)).toMatchObject({ status: 200 });
  // Without the other host's report, merging stays off.
  expect(await button()).toBe("none");
  expect(await firstControl(hub, headers)).toMatchObject({
    unavailable: "no-merge-identity",
  });
  expect(await reporter(report)).toMatchObject({
    status: 200,
    payload: { step: "idle" },
  });
  expect(await button()).toBe("merge");
  const requestId = await newWish(hub, headers, "two-hosts");
  // The reporter is never given the wish, however it asks.
  expect(await reporter(report)).toMatchObject({ payload: { step: "idle" } });
  const reserve = { step: "reserve", requestId, evidence: EVIDENCE } as const;
  expect(await reporter(reserve)).toMatchObject({
    payload: { code: "effect-forbidden" },
  });
  expect(
    await sender({ ...sending, forRepository: "sample/widgets" }),
  ).toMatchObject({ payload: { step: "prepare", target: { requestId } } });
  const reserved = await sender(reserve);
  expect(reserved).toMatchObject({ payload: { step: "reserved" } });
  const { reservation } = reserved.payload as { reservation: string };
  const consume = { ...reserve, step: "consume", reservation } as const;
  expect(await reporter(consume)).toMatchObject({
    payload: { code: "effect-forbidden" },
  });
  expect(await sender(consume)).toMatchObject({
    payload: { step: "admitted" },
  });
  const settle = {
    step: "settle",
    requestId,
    reservation,
    outcome: { kind: "merged", mergeCommitSha: "c".repeat(40) },
  } as const;
  expect(await reporter(settle)).toMatchObject({
    payload: { code: "effect-forbidden" },
  });
  expect(await sender(settle)).toMatchObject({ status: 200 });
  expect((await firstControl(hub, headers)).wish?.stage).toBe("merged");
});

test("a report that is refused, stale, from an earlier start or for another origin turns merging off", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { sender, reporter, quiet, button } = await twoHosts(scratch, hub);
  const both = async (said: Payload) => {
    expect(await sender(sending)).toMatchObject({ status: 200 });
    expect(await reporter(said)).toMatchObject({ status: 200 });
  };
  await both(report);
  expect(await button()).toBe("merge");
  // An agent there could reach the dashboard or see the browser's state.
  await both({ ...report, isolated: false });
  expect(await button()).toBe("none");
  await both(report);
  await both({ ...report, dashboardOrigin: "https://elsewhere.example" });
  expect(await button()).toBe("none");
  // Ninety seconds after its last report, only the sender is still heard.
  await both(report);
  for (let step = 0; step < 4; step++) {
    scratch.advance(25_000);
    expect(await sender(sending)).toMatchObject({ status: 200 });
  }
  expect(await button()).toBe("none");
  // A report from before the host's last start does not count.
  await both(report);
  expect(await button()).toBe("merge");
  const restarted = await quiet.restart();
  expect(await sender(sending)).toMatchObject({ status: 200 });
  expect(await button()).toBe("none");
  expect(restarted.incarnation).toBe(quiet.state.current().incarnation);
  const again = signer(scratch, hub, quiet.state.current());
  expect(await again(report)).toMatchObject({ status: 200 });
  expect(await button()).toBe("merge");
});

test("a sending host must still show the front's secret, whatever the other host reports", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { sender, reporter, button } = await twoHosts(scratch, hub);
  const { frontSecretDigest: _digest, ...unproved } = sending;
  expect(await reporter(report)).toMatchObject({ status: 200 });
  expect(await sender(unproved)).toMatchObject({ status: 200 });
  expect(await button()).toBe("none");
  expect(
    await sender({ ...sending, frontSecretDigest: `sha256:${"0".repeat(64)}` }),
  ).toMatchObject({ status: 200 });
  expect(await button()).toBe("none");
  expect(await sender(sending)).toMatchObject({ status: 200 });
  expect(await button()).toBe("merge");
});

test("a host that stops sending while a wish waits is not offered it, and with no sender left nothing is offered", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { sender, reporter, headers, button } = await twoHosts(scratch, hub);
  expect(await sender(sending)).toMatchObject({ status: 200 });
  expect(await reporter(report)).toMatchObject({ status: 200 });
  const requestId = await newWish(hub, headers, "switched");
  // The sender now says it sends no merges.
  expect(await sender(report)).toMatchObject({ payload: { step: "idle" } });
  expect(
    await sender({ step: "reserve", requestId, evidence: EVIDENCE }),
  ).toMatchObject({ payload: { code: "effect-forbidden" } });
  expect(await firstControl(hub, headers)).toMatchObject({
    wish: { stage: "waiting" },
  });
  expect(await button()).not.toBe("merge");
  // Both isolated, neither sends: no merge, and the dashboard says why.
  const quiet = { ...(await browser(hub)), ...DESKTOP };
  expect(await reporter(report)).toMatchObject({ status: 200 });
  expect((await firstControl(hub, quiet)).unavailable).toBe(
    "no-merge-identity",
  );
  // Back to sending: it is offered the wish that waited.
  expect(
    await sender({ ...sending, forRepository: "sample/widgets" }),
  ).toMatchObject({ payload: { step: "prepare", target: { requestId } } });
});
