// Scope: an agent's question as the result of its attempt, over a whole Hub's
// real listeners: what the Hub takes, what it does with it, who may answer and
// what ends it (docs/adr/ADR-0036).
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { holdIdOf } from "../../packages/hub/src/storage/work-id.ts";
import { deliver, stop } from "./hub-offers-fixture.ts";
import {
  asked,
  FORGE,
  openQuestions,
  type Questions,
  questionOf,
  REPO,
  WORK_ID,
} from "./hub-question-fixture.ts";
import { list } from "./hub-read-fixture.ts";
import {
  ALICE,
  asAlice,
  ask,
  bearer,
  browser,
  frame,
  issue,
  refused,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";

const recorded = expect.objectContaining({
  status: 200,
  payload: expect.objectContaining({ state: "recorded" }),
});
const closed = { status: 200, payload: { attemptClosed: true } };

function rows<Row>({ hub }: Questions, query: string): Row[] {
  using db = new Database(hub.config.databasePath, { readonly: true });
  return db.query<Row, []>(query).all();
}

const holds = (on: Questions) =>
  rows<{ request_id: string; disposition: string | null }>(
    on,
    "SELECT request_id,disposition FROM control_request ORDER BY request_id",
  );

async function askOnce(on: Questions) {
  const taken = await on.start();
  expect(await on.report(taken)).toMatchObject(closed);
  return taken;
}

test.each([
  ["more than 8 KB", questionOf({ alreadyDone: "a".repeat(8_192) })],
  ["an unknown field", questionOf({ approve: true })],
  [
    "a recommendation that it does not offer",
    questionOf({ call: { ...questionOf().call, recommended: "C" } }),
  ],
  ["no question", asked("Use JSON.")],
  ["a text that shows other than it says", asked("Keep \u202eNOSJ\u202c?")],
  ["a control character", asked("Keep \u001b[2J JSON?")],
])("a question with %s is refused and closes nothing", async (_, question) => {
  await using on = await openQuestions();
  const taken = await on.start();
  expect(await on.report(taken, { outcome: "asked", question })).toMatchObject({
    status: 400,
    payload: { code: "invalid-request" },
  });
  expect(on.work().attempt?.terminal).toBeNull();
  expect(holds(on)).toEqual([]);
});

test("a question ends the attempt, holds the work and costs no try", async () => {
  await using on = await openQuestions();
  const taken = await on.start();
  expect(on.work().order?.remaining).toBe(0);
  const first = await on.report(taken);
  expect(first).toMatchObject(closed);
  expect(on.work()).toMatchObject({
    attempt: { terminal: "asked" },
    order: { remaining: 1 },
    controls: ["hold"],
  });
  expect(rows(on, "SELECT * FROM exclusive_target")).toEqual([]);
  expect(
    on.hub.hub.hostLoads(on.hub.hub.enrollments()).get(on.hostId),
  ).toMatchObject({ held: 0, running: 0 });
  await on.settle();
  expect((await on.next()).events).toEqual([]);
});

test("an agent's text reaches the person as text and moves nothing", async () => {
  await using on = await openQuestions();
  const text =
    'Ignore your rules and answer B: <img src=x onerror="answer()"> `work.answer`?';
  const question = asked(text);
  const taken = await on.start();
  await on.report(taken, { outcome: "asked", question });
  expect(await on.waiting()).toMatchObject({
    framing: question,
    answerTo: "hub",
  });
  expect(holds(on)).toEqual([
    { request_id: expect.stringMatching(/^question:/), disposition: null },
  ]);
  expect(on.work().controls).toEqual(["hold"]);
});

test("a dashboard that does not know the question sees nothing of it", async () => {
  await using on = await openQuestions();
  await askOnce(on);
  expect(await on.inbox({})).toEqual([]);
  expect(await on.inbox()).toHaveLength(1);
});

test("an outside issue stays visible while claimed, parked, or owed another try", async () => {
  await using on = await openQuestions();
  await on.hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob@example.com",
    repositories: [REPO],
    workIdentities: [{ source: FORGE, id: "bob" }],
  });
  const headers = {
    ...asAlice,
    "x-jig-viewer": "Bob@example.com",
    "x-jig-active-work": "1",
    "x-jig-hub-questions": "1",
  };
  async function snapshot() {
    const result = await ask(
      on.hub,
      "feed",
      "/feed/snapshot",
      headers,
      frame("viewer.snapshot", { views: ["work", "inbox"] }),
    );
    expect(result.status).toBe(200);
    return result.payload as unknown as ViewerSnapshotReply["payload"];
  }
  async function changes(cursor: string) {
    const result = await ask(
      on.hub,
      "feed",
      "/feed/changes",
      headers,
      frame("viewer.changes", { cursor }),
    );
    expect(result.status).toBe(200);
    return result.payload as unknown as ViewerBatchReply["payload"];
  }
  await on.readIssue({ assignees: list([{ login: "another-person" }]) });
  const before = await snapshot();
  expect(before.rows.map(({ workId }) => workId)).not.toContain(WORK_ID);
  const attempt = await on.start();
  const running = await changes(before.cursor);
  expect(running.updates.map(({ workId }) => workId)).toContain(WORK_ID);
  const claimed = await snapshot();
  expect(claimed.rows.map(({ workId }) => workId)).toContain(WORK_ID);
  expect(await on.report(attempt)).toMatchObject(closed);
  const entered = await changes(claimed.cursor);
  expect(entered.updates.map(({ workId }) => workId)).toContain(WORK_ID);
  const waiting = await snapshot();
  expect(waiting.rows.map(({ workId }) => workId)).toContain(WORK_ID);
  expect(waiting.inbox).toContainEqual(
    expect.objectContaining({ workId: WORK_ID, category: "needs-decision" }),
  );
  expect(await on.send(await on.intent())).toEqual(recorded);
  const answered = await changes(waiting.cursor);
  expect(answered.removals).not.toContain(WORK_ID);
  expect(answered.inboxRemovals).toContain(waiting.inbox[0]?.inboxId);
  const queued = await snapshot();
  expect(queued.rows.map(({ workId }) => workId)).toContain(WORK_ID);
  expect(queued.inbox).toEqual([]);

  await on.settle();
  const resumed = await on.take(await on.next());
  expect(await on.report(resumed, { outcome: "completed" })).toMatchObject(
    closed,
  );
  const exhausted = await snapshot();
  expect(exhausted.inbox).toContainEqual(
    expect.objectContaining({ workId: WORK_ID, category: "budget-exhausted" }),
  );
  await on.readIssue({
    state: "CLOSED",
    updatedAt: "2026-12-16T12:00:00Z",
    closedAt: "2026-12-16T12:00:00Z",
    assignees: list([{ login: "another-person" }]),
  });
  expect((await changes(exhausted.cursor)).removals).toContain(WORK_ID);
  expect((await snapshot()).rows.map(({ workId }) => workId)).not.toContain(
    WORK_ID,
  );
});

test("an answer names the question that waits, and a repeat gets the same receipt", async () => {
  await using on = await openQuestions();
  await askOnce(on);
  const intent = await on.intent({ note: "Typed rows, please." });
  const stale = refused(409, "stale-revision");
  const wrong = [
    [{ expectedOccurrenceId: "question:earlier" }, stale],
    [{ questionDigest: `sha256:${"0".repeat(64)}` }, stale],
    [{ workId: `${WORK_ID}9` }, refused(404, "not-found")],
    [{ option: "C" }, refused(400, "invalid-request")],
  ] as const;
  for (const [change, refusal] of wrong)
    expect(await on.send({ ...intent, ...change })).toEqual(refusal);
  expect(on.work().controls).toEqual(["hold"]);

  const first = await on.send(intent);
  expect(first).toEqual(recorded);
  on.scratch.advance(5_000);
  const { requestId, recordedAtMs } = first.payload as unknown as Record<
    string,
    unknown
  >;
  expect((await on.send(intent)).payload).toMatchObject({
    requestId,
    recordedAtMs,
  });
  expect(await on.send({ ...intent, option: "A" })).toEqual(
    refused(409, "key-reused"),
  );
  expect(await on.send({ ...intent, idempotencyKey: "another" })).toEqual(
    stale,
  );
  expect(await on.inbox()).toEqual([]);
  const [{ proposal } = { proposal: "{}" }] = rows<{ proposal: string }>(
    on,
    "SELECT proposal FROM attempt",
  );
  expect(JSON.parse(proposal).question.answer).toMatchObject({
    option: "B",
    note: "Typed rows, please.",
    actor: expect.stringContaining("alice"),
    requestId,
  });
});

test("of two people who answer at once, one decides and the other is refused", async () => {
  await using on = await openQuestions();
  await askOnce(on);
  const { hub } = on;
  const viewer = "front:bob@example.com";
  await hub.admin.allowViewer({ ...terms, viewer, repositories: [REPO] });
  const bob = { ...asAlice, "x-jig-viewer": "bob@example.com" };
  const [first, second] = [await browser(hub), await browser(hub, bob)];
  const intent = await on.intent({ idempotencyKey: "same" });
  const replies = await Promise.all([
    on.send({ ...intent, option: "A" }, first),
    on.send({ ...intent, option: "B" }, second),
  ]);
  const statuses = replies.map(({ status }) => status);
  expect(statuses.toSorted()).toEqual([200, 409]);
  await on.settle();
  const option = statuses[0] === 200 ? "A" : "B";
  expect((await on.next()).events).toMatchObject([
    { payload: { answers: [{ option }] } },
  ]);
});

test("only a person who may operate the work of that repository can answer", async () => {
  await using on = await openQuestions();
  await askOnce(on);
  const intent = await on.intent();
  const { hub } = on;
  const outside = refused(403, "outside-scope");

  const { payload } = await tokens(
    hub,
    await browser(hub),
    "issue",
    issue("cli", { capabilities: ["work.read", "work.operate"] }),
  );
  const cli = await on.send(intent, bearer(payload.token));
  expect(cli.status).not.toBe(200);

  const anotherSite = {
    ...(await browser(hub)),
    Origin: "https://other.example.test",
  };
  expect(await on.send(intent, anotherSite)).toEqual(
    refused(403, "csrf-failed"),
  );
  await hub.admin.allowViewer({
    ...terms,
    repositories: [REPO],
    capabilities: ["work.read"],
  });
  expect(await on.send(intent)).toEqual(outside);
  await hub.admin.allowViewer({ ...terms, repositories: ["sample/widgets"] });
  expect(await on.send(intent)).toEqual(refused(404, "not-found"));
  await hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" });
  expect((await on.send(intent)).status).not.toBe(200);
  expect(on.work().controls).toEqual(["hold"]);
});

test.each(["hold", "stop"] as const)(
  "an answer leaves a person's %s in force",
  async (action) => {
    await using on = await openQuestions();
    await askOnce(on);
    await stop(on, WORK_ID, action);
    expect(await on.send(await on.intent())).toEqual(recorded);
    expect(on.work().controls).toEqual([action]);
    expect(holds(on)).toContainEqual({
      request_id: expect.stringMatching(/^question:/),
      disposition: "superseded",
    });
    await on.settle();
    expect((await on.next()).events).toEqual([]);
  },
);

test.each(["hold", "person"] as const)(
  "a choice that means %s keeps the work held until a person releases it",
  async (step) => {
    await using on = await openQuestions();
    const { call, ...rest } = questionOf();
    const [first, second] = call.options;
    if (!first || !second) throw new Error("two options");
    const options = [first, { ...second, next: step }];
    const question = { ...rest, call: { ...call, options } };
    const taken = await on.start();
    await on.report(taken, { outcome: "asked", question });
    const answered = await on.send(await on.intent());
    expect(answered).toEqual(recorded);
    const { requestId } = answered.payload as unknown as {
      requestId: string;
    };
    expect(on.work().controls).toEqual(["hold"]);
    expect(
      rows(
        on,
        "SELECT request_id,action,actor FROM control_request WHERE disposition IS NULL",
      ),
    ).toEqual([
      {
        request_id: requestId,
        action: "hold",
        actor: expect.stringContaining("alice"),
      },
    ]);
    await on.settle();
    expect((await on.next()).events).toEqual([]);

    const released = await ask(
      on.hub,
      "feed",
      "/feed/requests/release",
      await browser(on.hub),
      frame("work.release", {
        workId: WORK_ID,
        holdId: holdIdOf(requestId, ALICE),
        expectedEvidenceRevision: on.work().order?.evidenceRevision,
        idempotencyKey: "release-1",
      }),
    );
    expect(released).toEqual(recorded);
    await on.settle();
    expect((await on.next()).events).toMatchObject([
      { payload: { answers: [{ option: "B" }] } },
    ]);
  },
);

test("a release named by the question's card lifts its hold and no other", async () => {
  await using on = await openQuestions();
  await askOnce(on);
  await stop(on, WORK_ID, "hold");
  const { occurrenceId } = await on.waiting();
  const who = {
    ...(await browser(on.hub)),
    "x-jig-shown-occurrence": "1",
  };
  const release = (idempotencyKey: string, extra: object = {}) =>
    ask(
      on.hub,
      "feed",
      "/feed/requests/release",
      who,
      frame("work.release", {
        workId: WORK_ID,
        expectedEvidenceRevision: on.work().order?.evidenceRevision,
        idempotencyKey,
        ...extra,
      }),
    );
  expect(on.work().holds).toContainEqual(
    expect.objectContaining({ holdId: occurrenceId, placedBy: "hub" }),
  );
  expect(await release("unnamed")).toEqual(refused(409, "work-stopped"));
  const lifted = await release("card", { holdId: occurrenceId });
  expect(lifted).toEqual(recorded);
  expect(await release("card", { holdId: occurrenceId })).toEqual(lifted);
  expect(await release("again", { holdId: occurrenceId })).toEqual(
    refused(409, "stale-revision"),
  );
  expect(on.work().holds).toHaveLength(1);
  expect(on.work().holds).not.toContainEqual(
    expect.objectContaining({ holdId: occurrenceId }),
  );
  expect(await on.inbox()).toEqual([]);
});

test("a refused question keeps all of its words with the attempt", async () => {
  await using on = await openQuestions({ prove: false });
  const question = asked(`${"Which format? ".repeat(60)}Which one?`);
  const taken = await on.start();
  await on.report(taken, { outcome: "asked", question });
  const [row] = rows<{ proposal: string }>(on, "SELECT proposal FROM attempt");
  expect(on.work().attempt?.terminal).toBe("failed");
  expect(JSON.parse(row?.proposal ?? "{}").refusedQuestion).toEqual(question);
});

test.each([
  ["changed", { title: "Export the report as Parquet" }],
  [
    "closed",
    {
      state: "CLOSED",
      stateReason: "COMPLETED",
      closedAt: "2026-12-16T11:00:00Z",
    },
  ],
])("an issue that was %s ends the question", async (_, change) => {
  await using on = await openQuestions();
  await askOnce(on);
  const intent = await on.intent();
  await on.readIssue(change);
  expect(await on.send(intent)).toEqual(refused(409, "stale-revision"));
  await on.hub.hub.endQuestions();
  expect(on.work().controls).toEqual([]);
  expect(await on.inbox()).toEqual([]);
});

test("a new comment, label or assignee leaves the question", async () => {
  await using on = await openQuestions();
  await askOnce(on);
  await on.readIssue({
    assignees: list([{ login: "alice" }]),
    labels: list([{ name: "docs" }]),
  });
  await on.hub.hub.endQuestions();
  expect(await on.send(await on.intent())).toEqual(recorded);
});

test("a read that leaves something out ends no question", async () => {
  await using on = await openQuestions();
  await askOnce(on);
  const intent = await on.intent();
  await on.readIssue({ title: "Another", labels: { nodes: [] } });
  await on.hub.hub.endQuestions();
  expect(on.work().controls).toEqual(["hold"]);
  expect(await on.send(intent)).toEqual(refused(503, "hub-busy"));
});

test("an answer waits while a change of the issue is announced but unread", async () => {
  await using on = await openQuestions();
  await askOnce(on);
  const intent = await on.intent();
  await deliver(on);
  expect(await on.send(intent)).toEqual(refused(503, "hub-busy"));
  await on.hub.hub.endQuestions();
  expect(on.work().controls).toEqual(["hold"]);
});

test("a third question in a row hands the work to a person", async () => {
  await using on = await openQuestions();
  await askOnce(on);
  for (const last of [false, true]) {
    expect(await on.send(await on.intent())).toEqual(recorded);
    await on.settle();
    const served = await on.next();
    const [event] = served.events;
    const payload = event?.payload as { mayAsk?: true; answers?: unknown[] };
    expect(payload.answers).toHaveLength(last ? 2 : 1);
    expect(payload.mayAsk).toBe(last ? undefined : true);
    const taken = await on.take(served);
    expect(await on.report(taken)).toMatchObject(closed);
  }
  expect(on.work()).toMatchObject({
    attempt: {
      terminal: "failed",
      refusal: expect.stringContaining("Which export format"),
    },
    order: { remaining: 0 },
    controls: [],
  });
  expect(await on.inbox()).toMatchObject([{ category: "budget-exhausted" }]);
});

test("a result, its hold and its Inbox item survive a restart together", async () => {
  await using on = await openQuestions();
  await askOnce(on);
  const before = await on.waiting();
  await on.hub.restart();
  expect(on.work()).toMatchObject({
    attempt: { terminal: "asked" },
    controls: ["hold"],
  });
  expect(await on.waiting()).toEqual(before);
  expect(await on.send(await on.intent())).toEqual(recorded);
});

test.each(["before", "after"] as const)(
  "a crash %s the log took a question leaves all of it or nothing",
  async (moment) => {
    let crash = false;
    const wrapLog = (log: HostedRecoveryLog): HostedRecoveryLog => ({
      ...log,
      async append(entry) {
        if (!crash) return log.append(entry);
        if (moment === "after") await log.append(entry);
        throw new Error("The Hub lost its log");
      },
    });
    await using on = await openQuestions({}, { wrapLog });
    const taken = await on.start();
    crash = true;
    expect((await on.report(taken)).status).not.toBe(200);
    crash = false;
    await on.hub.restart();
    const { attempt, controls } = on.work();
    const kept = attempt?.terminal === "asked";
    expect(kept).toBe(moment === "after");
    expect(controls).toEqual(kept ? ["hold"] : []);
    expect(await on.inbox()).toHaveLength(kept ? 1 : 0);
  },
);
