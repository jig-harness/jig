// Scope: a press on a row that is no longer so. The dashboard offers these
// buttons before its feed has caught up, so the Hub alone must refuse them.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";
import { publicationPreviewBytes } from "../../packages/protocol/src/publication-preview.ts";
import { openWork, PULL } from "./hub-work-fixture.ts";
import { helloFrame, openDirectDispatch } from "./hub-dispatch-fixture.ts";
import { claim, LEASE, REPO, WORK_ID } from "./hub-offers-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import {
  browserPost,
  DESKTOP,
  firstControl,
  keep,
  mergeTerms,
  wish,
} from "./hub-merge-fixture.ts";
import { ask, browser, frame, refused, terms } from "./hub-viewer-requests.ts";
import { claimedWork, repositories, WORK } from "./hub-work-result-fixture.ts";

type Env = Awaited<ReturnType<typeof openDirectDispatch>>;
type Outcome = "failed" | "refused" | "aborted" | "completed";

const shown = (env: Env) => {
  const work = env.hub.hub.workItem(WORK_ID, [String(REPO_ID)]);
  return {
    revision: work?.order?.evidenceRevision ?? work?.item.evidenceRevision ?? 0,
    attempt: work?.attempt?.number,
    remaining: work?.order?.remaining,
  };
};

async function attempt(env: Env, number: number, outcome?: Outcome) {
  const served = await env.feed.poll(null);
  const lease = `${number}`.repeat(LEASE.length).slice(0, LEASE.length);
  expect(await claim(env, served, lease)).toMatchObject({ ok: true });
  if (!outcome) return;
  const event = served.events[0];
  assert(event?.kind === "work.offered");
  const nowMs = env.scratch.clock.now();
  expect(
    await env.hub.hub.recordWorkResult({
      hostId: env.host.state.current().hostId,
      id: `result-${number}`,
      authorityGeneration: 1,
      nowMs,
      result: {
        workId: WORK_ID,
        attempt: number,
        leaseId: lease,
        idempotencyKey: `result-${number}`,
        resultKind: "terminal",
        outcome,
        evidenceRevision: event.payload.evidenceRevision,
        completedAtMs: nowMs,
      },
    }),
  ).toMatchObject({ ok: true });
}

const requestOf = (reply: { payload: object } | undefined) =>
  (reply?.payload as { requestId?: string } | undefined)?.requestId;

const press = async (reply: Promise<Response>) => {
  const answer = await reply;
  const { payload } = (await answer.json()) as {
    payload: { code?: string; requestId?: string };
  };
  return { status: answer.status, code: payload.code, id: payload.requestId };
};

const retryPress = (env: Env, payload: object) =>
  press(
    env.post(
      "/feed/requests/retry",
      frame("work.retry", {
        workId: WORK_ID,
        idempotencyKey: randomBytes(8).toString("hex"),
        ...payload,
      }),
      env.authHeaders,
    ),
  );

for (const outcome of [
  undefined,
  "failed",
  "refused",
  "aborted",
  "completed",
] as const) {
  test(`a dispatch from before attempt 1 ${outcome ?? "started"} starts nothing`, async () => {
    await using env = await openDirectDispatch();
    const expectedEvidenceRevision = await env.seedIssue(12);
    const first = await press(
      env.dispatchRequest({ expectedEvidenceRevision }),
    );
    expect(first.status).toBe(200);
    await attempt(env, 1, outcome);
    const late = await press(env.dispatchRequest({ expectedEvidenceRevision }));
    expect(late.status).toBeGreaterThanOrEqual(400);
    expect((await env.feed.poll(null)).events).toEqual([]);
  });
}

for (const [name, change] of [
  ["work.operate", { capabilities: ["work.read", "health.read"] }],
  ["the repository", { repositories: ["sample/other"] }],
] as const) {
  test(`dispatch and retry end with the loss of ${name}`, async () => {
    await using env = await openDirectDispatch();
    const expectedEvidenceRevision = await env.seedIssue(12);
    expect(
      (await press(env.dispatchRequest({ expectedEvidenceRevision }))).status,
    ).toBe(200);
    await attempt(env, 1, "failed");
    await env.hub.admin.allowViewer({
      ...terms,
      repositories: [REPO],
      capabilities: ["work.read", "work.operate", "health.read"],
      ...change,
    });
    const dispatch = await press(
      env.dispatchRequest({ expectedEvidenceRevision }),
    );
    const again = await retryPress(env, {
      expectedEvidenceRevision,
      attempt: 1,
    });
    expect([dispatch.status, again.status]).toEqual([403, 403]);
    // The page signs in again and still shows the old row.
    const hello = await env.post("/feed/hello", helloFrame);
    const { payload } = (await hello.json()) as {
      payload: { csrfToken?: string };
    };
    env.authHeaders["X-Jig-Csrf"] = payload.csrfToken ?? "";
    const fresh = [
      await press(env.dispatchRequest({ expectedEvidenceRevision })),
      await retryPress(env, { expectedEvidenceRevision, attempt: 1 }),
    ];
    for (const { code } of fresh)
      expect(["outside-scope", "not-found"]).toContain(code ?? "");
    expect(shown(env).remaining).toBe(0);
  });
}

test("a retry names the attempt that was shown, once", async () => {
  await using env = await openDirectDispatch();
  const expectedEvidenceRevision = await env.seedIssue(12);
  await press(env.dispatchRequest({ expectedEvidenceRevision }));
  await attempt(env, 1);
  const on = { expectedEvidenceRevision, attempt: 1 };
  expect(await retryPress(env, on)).toMatchObject({ code: "budget-exhausted" });
  await endFirst(env);
  const pressed = { ...on, idempotencyKey: "one-press" };
  const both = await Promise.all([
    retryPress(env, pressed),
    retryPress(env, pressed),
  ]);
  expect(both.map(({ status }) => status)).toEqual([200, 200]);
  expect(both[0]?.id).toBe(both[1]?.id);
  expect(shown(env).remaining).toBe(1);
  expect(await retryPress(env, on)).toMatchObject({ code: "budget-exhausted" });
  const { revision } = shown(env);
  expect(
    (await press(env.dispatchRequest({ expectedEvidenceRevision: revision })))
      .status,
  ).toBe(200);
  await attempt(env, 2, "failed");
  // The evidence revision is the same: only the attempt tells them apart.
  expect(shown(env)).toMatchObject({ revision, attempt: 2, remaining: 0 });
  expect(
    await retryPress(env, { expectedEvidenceRevision: revision, attempt: 1 }),
  ).toMatchObject({ status: 409, code: "stale-revision" });
  expect(await retryPress(env, pressed)).toMatchObject(both[0] ?? {});
  expect(shown(env).remaining).toBe(0);
});

async function endFirst(env: Env) {
  const nowMs = env.scratch.clock.now();
  expect(
    await env.hub.hub.recordWorkResult({
      hostId: env.host.state.current().hostId,
      id: "result-1",
      authorityGeneration: 1,
      nowMs,
      result: {
        workId: WORK_ID,
        attempt: 1,
        leaseId: "1".repeat(LEASE.length),
        idempotencyKey: "result-1",
        resultKind: "terminal",
        outcome: "failed",
        evidenceRevision: shown(env).revision,
        completedAtMs: nowMs,
      },
    }),
  ).toMatchObject({ ok: true });
}

test("a merge refuses the head, base, hold and right it was not shown", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch, {
    merge: {
      readiness: () => ({ identityReady: true }),
      isolatedHost: () => true,
    },
  });
  await hub.admin.allowViewer(mergeTerms);
  const paths = ["src/widget.ts"];
  await keep(hub, scratch.clock.now(), { paths });
  const headers = { ...(await browser(hub)), ...DESKTOP };
  const seen = await firstControl(hub, headers);
  expect(seen.button).toBe("merge");
  const pressed = wish(seen.evidenceRevision, {
    ...(seen.occurrenceId ? { expectedOccurrenceId: seen.occurrenceId } : {}),
  });
  expect(pressed.workId).toBe(PULL);
  for (const change of [
    { head: "c".repeat(40) },
    { base: "d".repeat(40) },
    { ref: "release" },
    { hold: true },
    { failed: true },
    { closed: true },
  ]) {
    scratch.advance(1_000);
    await keep(hub, scratch.clock.now(), { paths, ...change });
    const late = await browserPost(hub, headers, "wish", pressed);
    expect(late.status).toBe(409);
  }
  scratch.advance(1_000);
  await keep(hub, scratch.clock.now(), { paths });
  const now = await firstControl(hub, headers);
  const current = wish(now.evidenceRevision, {
    ...(now.occurrenceId ? { expectedOccurrenceId: now.occurrenceId } : {}),
  });
  await hub.admin.allowViewer({ ...mergeTerms, capabilities: ["work.read"] });
  expect((await browserPost(hub, headers, "wish", current)).status).toBe(403);
  await hub.admin.allowViewer(mergeTerms);
  const again = { ...(await browser(hub)), ...DESKTOP };
  const twice = await Promise.all([
    browserPost(hub, again, "wish", current),
    browserPost(hub, again, "wish", current),
  ]);
  expect(twice.map(({ status }) => status)).toEqual([200, 200]);
  expect(requestOf(twice[0])).toBeDefined();
  expect(requestOf(twice[0])).toBe(requestOf(twice[1]));
  expect(
    await browserPost(hub, again, "wish", { ...current, idempotencyKey: "2" }),
  ).toEqual(refused(409, "exclusivity-held"));
});

test("a publication refuses a result, decision or right it was not shown", async () => {
  using scratch = enrollmentScratch();
  const isolated: string[] = [];
  await using hub = await openHub(scratch, "hub", {
    repositories,
    dashboardApprovalHosts: isolated,
  });
  const host = await claimedWork(hub, scratch);
  isolated.push(hub.hub.enrollments()[0]?.hostId ?? "");
  await hub.admin.allowViewer(terms);
  const shownAs = { "x-jig-shown-occurrence": "1" };
  const headers = { ...(await browser(hub)), ...shownAs };
  const post = (
    verb: string,
    payload: object,
    as: Record<string, string> = headers,
  ) =>
    ask(
      hub,
      "feed",
      `/feed/work/publication/${verb}`,
      as,
      frame(`work.publication.${verb}`, payload),
    );
  async function propose(body: string) {
    const preview = {
      commit: createHash("sha1").update(body).digest("hex"),
      title: "Result",
      body,
      files: ["README.md"],
      protectedFiles: [],
      diff: "+line",
    };
    await host.report(
      {
        resultKind: "proposal",
        outcome: "proposed",
        idempotencyKey: body,
        approvalId: "f".repeat(24),
        patchDigest: digestOf("patch"),
        publicationPreview: {
          ...preview,
          digest: digestOf(publicationPreviewBytes(preview)),
        },
      },
      randomBytes(16).toString("hex"),
    );
    const { payload } = await post("show", { workId: WORK });
    const status = payload as unknown as {
      occurrenceId?: string;
      attempt: number;
      preview: { digest: string };
      canApprove: boolean;
    };
    expect(status.canApprove).toBe(true);
    return {
      workId: WORK,
      attempt: status.attempt,
      digest: status.preview.digest,
      expectedOccurrenceId: status.occurrenceId,
      action: "approve",
      idempotencyKey: body,
    };
  }
  const first = await propose("first");
  const next = await propose("second");
  const stale = refused(409, "stale-revision");
  expect(await post("decide", first)).toEqual(stale);
  expect(await post("decide", { ...next, attempt: 2 })).toEqual(stale);
  await hub.admin.allowViewer({ ...terms, capabilities: ["work.read"] });
  expect((await post("decide", next)).status).toBe(403);
  const reader = await browser(hub);
  expect(await post("decide", next, reader)).toEqual(
    refused(403, "outside-scope"),
  );
  await hub.admin.allowViewer(terms);
  const again = { ...(await browser(hub)), ...shownAs };
  const twice = await Promise.all([
    post("decide", next, again),
    post("decide", next, again),
  ]);
  expect(twice.map(({ status }) => status)).toEqual([200, 200]);
  expect(requestOf(twice[0])).toBe(requestOf(twice[1]));
  // Another tab that still shows the undecided result.
  const other = await post("decide", { ...next, idempotencyKey: "tab" }, again);
  expect(other).toEqual(stale);
  await host.report({ outcome: "failed" });
  for (const idempotencyKey of ["ended", "ended-2"])
    expect(await post("decide", { ...next, idempotencyKey }, again)).toEqual(
      stale,
    );
});

test("a dispatch from before attempt 1 is not refused once a retry was granted", async () => {
  // Why the page keeps Dispatch back until its feed has caught up: the press
  // names no attempt. It still starts the granted attempt only once.
  await using env = await openDirectDispatch();
  const expectedEvidenceRevision = await env.seedIssue(12);
  await press(env.dispatchRequest({ expectedEvidenceRevision }));
  await attempt(env, 1, "failed");
  const granted = await retryPress(env, {
    expectedEvidenceRevision,
    attempt: 1,
  });
  expect(granted.status).toBe(200);
  const both = await Promise.all([
    press(env.dispatchRequest({ expectedEvidenceRevision })),
    press(env.dispatchRequest({ expectedEvidenceRevision })),
  ]);
  expect(both.map(({ status }) => status).sort((a, b) => a - b)).toEqual([
    200, 409,
  ]);
  expect((await env.feed.poll(null)).events).toHaveLength(1);
});

for (const [named, status] of [
  [null, 409],
  [2, 409],
  [1, 200],
  [undefined, 200],
] as const) {
  const names =
    named === undefined
      ? "no attempt field"
      : named === null
        ? "that it showed no attempt"
        : `attempt ${named}`;
  test(`a dispatch that names ${names}, after attempt 1 ended at the same revision, answers ${status}`, async () => {
    await using env = await openDirectDispatch();
    const expectedEvidenceRevision = await env.seedIssue(12);
    const before = {
      expectedEvidenceRevision,
      attempt: null,
      idempotencyKey: "before-attempt-1",
    };
    const first = await press(env.dispatchRequest(before));
    expect(first.status).toBe(200);
    await attempt(env, 1, "failed");
    expect(
      (await retryPress(env, { expectedEvidenceRevision, attempt: 1 })).status,
    ).toBe(200);
    expect(shown(env)).toMatchObject({
      revision: expectedEvidenceRevision,
      attempt: 1,
      remaining: 1,
    });
    // The same request again answers with its first receipt.
    expect(await press(env.dispatchRequest(before))).toEqual(first);
    const late = await press(
      env.dispatchRequest({
        expectedEvidenceRevision,
        ...(named === undefined ? {} : { attempt: named }),
      }),
    );
    expect(late.status).toBe(status);
    if (status === 409) {
      expect(late.code).toBe("stale-revision");
      expect((await env.feed.poll(null)).events).toEqual([]);
      expect(shown(env).remaining).toBe(1);
    } else expect((await env.feed.poll(null)).events).toHaveLength(1);
  });
}

test("a dispatch that did not show the open attempt is refused as stale, not as taken", async () => {
  await using env = await openDirectDispatch();
  const expectedEvidenceRevision = await env.seedIssue(12);
  const before = {
    expectedEvidenceRevision,
    attempt: null,
    idempotencyKey: "before-attempt-1",
  };
  const first = await press(env.dispatchRequest(before));
  expect(first.status).toBe(200);
  await attempt(env, 1);
  expect(await press(env.dispatchRequest(before))).toEqual(first);
  expect(
    await press(
      env.dispatchRequest({ expectedEvidenceRevision, attempt: null }),
    ),
  ).toMatchObject({ status: 409, code: "stale-revision" });
  for (const named of [{}, { attempt: 1 }])
    expect(
      await press(env.dispatchRequest({ expectedEvidenceRevision, ...named })),
    ).toMatchObject({ status: 409, code: "exclusivity-held" });
  expect((await env.feed.poll(null)).events).toEqual([]);
});

test("the offer transaction refuses an attempt the page did not show, also when the earlier read missed it", async () => {
  await using env = await openDirectDispatch();
  const expectedEvidenceRevision = await env.seedIssue(12);
  const none = { expectedEvidenceRevision, attempt: null };
  expect((await press(env.dispatchRequest(none))).status).toBe(200);
  await attempt(env, 1, "failed");
  expect(
    (await retryPress(env, { expectedEvidenceRevision, attempt: 1 })).status,
  ).toBe(200);
  // The route reads the newest attempt before its network reads; the
  // transaction that records the offer must see it by itself.
  Object.assign(env.hub.hub, { attemptUnseen: () => false });
  expect(await press(env.dispatchRequest(none))).toMatchObject({
    status: 409,
    code: "stale-revision",
  });
  expect((await env.feed.poll(null)).events).toEqual([]);
  expect(shown(env).remaining).toBe(1);
});
