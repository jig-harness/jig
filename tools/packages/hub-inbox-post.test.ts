// Scope: `inbox.post` and `inbox.list` on a real Hub: who may post a message to
// the Inbox, that a new question is refused there, what the one ordered list
// shows, and that a viewer whose grant does not cover the repository neither
// posts nor reads there.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  INBOX_LIST_PATH,
  INBOX_MESSAGE_LIFETIME_MS,
  INBOX_POST_PATH,
  isInboxListReply,
  isInboxPostReply,
  MAX_INBOX_POSTS_PER_HOUR,
  MAX_INBOX_TEXT_BYTES,
  QUESTION_BELONGS_TO_A_TOPIC,
} from "../../packages/protocol/src/inbox-post.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import {
  DAY,
  HOUR,
  ask,
  asAlice,
  bearer,
  browser,
  frame,
  issue,
  principalOfAlice,
  refused,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";

const WIDGETS = { repositoryId: "12345", repoId: "sample/widgets" };
const OTHER = { repositoryId: "67890", repoId: "sample/other" };

const message = (more: object = {}) =>
  frame("inbox.post", {
    repoId: WIDGETS.repoId,
    workId: "issue:github.com:12345:7",
    kind: "message",
    text: "Ship the cache change before the freeze?",
    dueAtMs: 9_000_000,
    frees: "the cache rollout",
    device: "phone",
    answerWhere: "in the chat on the build machine",
    idempotencyKey: "q-1",
    ...more,
  });

/** What the Hub sent its recovery log: each entry's payload and evidence, and
 * each purge. */
function logSpy() {
  const payloads: string[] = [];
  const evidence: string[] = [];
  const purged: string[] = [];
  const wrapLog = (log: HostedRecoveryLog): HostedRecoveryLog => ({
    ...log,
    append: (entry) => {
      payloads.push(new TextDecoder().decode(entry.payload));
      if (entry.evidence) evidence.push(entry.evidence.objectId);
      return log.append(entry);
    },
    purgeEvidence: (fence, marker) => {
      purged.push(marker.objectId);
      return log.purgeEvidence(fence, marker);
    },
  });
  return { payloads, evidence, purged, wrapLog };
}

async function openInbox(name: string, spy = logSpy()) {
  const scratch = enrollmentScratch();
  const hub = await openHub(scratch, name, {
    repositories: [WIDGETS, OTHER],
    wrapLog: spy.wrapLog,
  });
  return {
    hub,
    spy,
    advance: (ms: number) => scratch.advance(ms),
    /** What the Hub's upkeep does every ten minutes. */
    expire: () =>
      hub.hub.expireInboxMessages(
        scratch.clock.now() - INBOX_MESSAGE_LIFETIME_MS,
      ),
    post: (headers: Record<string, string>, message: object) =>
      ask(hub, "feed", INBOX_POST_PATH, headers, message),
    list: (headers: Record<string, string>, limit = 100) =>
      ask(
        hub,
        "feed",
        INBOX_LIST_PATH,
        headers,
        frame("inbox.list", { limit }),
      ),
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

test("a person posts messages, and the Inbox lists them in one order with what each states", async () => {
  await using inbox = await openInbox("inbox-post-order");
  await inbox.hub.admin.allowViewer(terms);
  const alice = await browser(inbox.hub);

  const plain = await inbox.post(
    alice,
    frame("inbox.post", {
      repoId: WIDGETS.repoId,
      workId: null,
      kind: "message",
      text: "The nightly build moved to the new runner.",
      dueAtMs: null,
      frees: null,
      device: null,
      answerWhere: null,
      idempotencyKey: "m-1",
    }),
  );
  expect(plain.status).toBe(200);
  const later = await inbox.post(
    alice,
    message({ idempotencyKey: "q-2", dueAtMs: 12_000_000, text: "Later?" }),
  );
  expect(later.status).toBe(200);
  const sooner = await inbox.post(alice, message());
  expect(sooner.status).toBe(200);
  expect(
    isInboxPostReply({
      kind: "inbox.post",
      v: 1,
      id: "r",
      replyTo: "request",
      payload: sooner.payload,
    }),
  ).toBe(true);
  expect(sooner.payload).toMatchObject({ created: true });

  const listed = await inbox.list(alice);
  expect(listed.status).toBe(200);
  expect(
    isInboxListReply({
      kind: "inbox.list",
      v: 1,
      id: "r",
      replyTo: "request",
      payload: listed.payload,
    }),
  ).toBe(true);
  const { messages, more } = listed.payload as unknown as {
    messages: Array<Record<string, unknown>>;
    more: number;
  };
  expect(more).toBe(0);
  expect(messages.map((message) => message.text)).toEqual([
    "Ship the cache change before the freeze?",
    "Later?",
    "The nightly build moved to the new runner.",
  ]);
  expect(messages[0]).toMatchObject({
    repoId: WIDGETS.repoId,
    workId: "issue:github.com:12345:7",
    kind: "message",
    dueAtMs: 9_000_000,
    frees: "the cache rollout",
    device: "phone",
    answerWhere: "in the chat on the build machine",
    sender: principalOfAlice,
    untrusted: true,
  });
  expect(messages[2]).toMatchObject({
    kind: "message",
    dueAtMs: null,
    frees: null,
    device: null,
    answerWhere: null,
  });

  const shorter = await inbox.list(alice, 1);
  expect((shorter.payload as unknown as { more: number }).more).toBe(2);
});

test("the same key posts once, and another message under it is refused", async () => {
  await using inbox = await openInbox("inbox-post-replay");
  await inbox.hub.admin.allowViewer(terms);
  const alice = await browser(inbox.hub);

  const first = await inbox.post(alice, message());
  const again = await inbox.post(alice, message());
  expect(again.status).toBe(200);
  expect(again.payload).toMatchObject({
    messageId: (first.payload as unknown as { messageId: string }).messageId,
    created: false,
  });
  expect(
    await inbox.post(alice, message({ text: "Another wording?" })),
  ).toEqual(refused(409, "key-reused"));
  const listed = await inbox.list(alice);
  expect(
    (listed.payload as unknown as { messages: unknown[] }).messages,
  ).toHaveLength(1);
});

test("a post outside the grant, without work.operate, without the synchronizer token or too long is refused", async () => {
  await using inbox = await openInbox("inbox-post-scope");
  await inbox.hub.admin.allowViewer(terms);
  const alice = await browser(inbox.hub);

  expect(await inbox.post(alice, message({ repoId: OTHER.repoId }))).toEqual(
    refused(403, "outside-scope"),
  );
  expect(await inbox.post(asAlice, message())).toEqual(
    refused(403, "csrf-failed"),
  );
  expect(
    await inbox.post(
      alice,
      message({ text: "x".repeat(MAX_INBOX_TEXT_BYTES + 1) }),
    ),
  ).toEqual(refused(400, "invalid-request"));

  await inbox.hub.admin.allowViewer({ ...terms, capabilities: ["work.read"] });
  const reader = await browser(inbox.hub);
  expect(await inbox.post(reader, message())).toEqual(
    refused(403, "outside-scope"),
  );
});

test("a viewer whose grant does not cover the repository reads none of its messages", async () => {
  await using inbox = await openInbox("inbox-post-hidden");
  await inbox.hub.admin.allowViewer(terms);
  const alice = await browser(inbox.hub);
  expect((await inbox.post(alice, message())).status).toBe(200);

  await inbox.hub.admin.allowViewer({
    ...terms,
    repositories: [OTHER.repoId],
  });
  const narrowed = await browser(inbox.hub);
  const listed = await inbox.list(narrowed);
  expect(listed.status).toBe(200);
  expect(listed.payload).toMatchObject({ messages: [], more: 0 });
});

test("a CLI token with work.operate posts without a browser's synchronizer token", async () => {
  await using inbox = await openInbox("inbox-post-cli");
  await inbox.hub.admin.allowViewer(terms);
  const alice = await browser(inbox.hub);
  const issued = await tokens(
    inbox.hub,
    alice,
    "issue",
    issue("cli-key", { capabilities: ["work.read", "work.operate"] }),
  );
  expect(issued.status).toBe(200);
  const cli = bearer(issued.payload.token);

  const posted = await inbox.post(cli, message());
  expect(posted.status).toBe(200);
  const listed = await inbox.list(alice);
  expect(listed.payload).toMatchObject({
    messages: [expect.objectContaining({ kind: "message" })],
  });
});

test("a sender that posted its hourly allowance is refused until the hour has passed", async () => {
  await using inbox = await openInbox("inbox-post-rate");
  await inbox.hub.admin.allowViewer(terms);
  const alice = await browser(inbox.hub);
  for (let n = 0; n < MAX_INBOX_POSTS_PER_HOUR; n += 1)
    expect(
      (await inbox.post(alice, message({ idempotencyKey: `q-${n}` }))).status,
    ).toBe(200);
  expect(
    await inbox.post(alice, message({ idempotencyKey: "one-more" })),
  ).toEqual(refused(429, "rate-limited"));
  inbox.advance(HOUR);
  expect(
    (await inbox.post(alice, message({ idempotencyKey: "one-more" }))).status,
  ).toBe(200);
});

test("a sender may leave out what it does not state, and a message leaves the list 14 days after it was posted", async () => {
  await using inbox = await openInbox("inbox-post-unstated");
  await inbox.hub.admin.allowViewer(terms);
  const alice = await browser(inbox.hub);
  const posted = await inbox.post(
    alice,
    frame("inbox.post", {
      repoId: WIDGETS.repoId,
      kind: "message",
      text: "The nightly build moved to the new runner.",
      idempotencyKey: "m-1",
    }),
  );
  expect(posted.status).toBe(200);
  expect((await inbox.list(alice)).payload).toMatchObject({
    messages: [
      {
        workId: null,
        dueAtMs: null,
        frees: null,
        device: null,
        answerWhere: null,
      },
    ],
  });
  inbox.advance(14 * DAY);
  expect((await inbox.list(alice)).payload).toMatchObject({
    messages: [],
    more: 0,
  });
  // Upkeep removes it, and its key is free again.
  expect(await inbox.expire()).toBe(1);
  const again = await inbox.post(
    alice,
    frame("inbox.post", {
      repoId: WIDGETS.repoId,
      kind: "message",
      text: "Another message under the old key.",
      idempotencyKey: "m-1",
    }),
  );
  expect(again.status).toBe(200);
  expect(again.payload).toMatchObject({ created: true });
});

test("the recovery log keeps a digest of the text, and the text beside it until the message expires", async () => {
  await using inbox = await openInbox("inbox-post-evidence");
  await inbox.hub.admin.allowViewer(terms);
  const alice = await browser(inbox.hub);
  const secret = "Rotate the deploy key before Friday?";
  const posted = await inbox.post(
    alice,
    message({ text: secret, frees: "the release", answerWhere: "in chat" }),
  );
  expect(posted.status).toBe(200);
  const { messageId, postedAtMs } = posted.payload as unknown as {
    messageId: string;
    postedAtMs: number;
  };
  const objectId = `inbox-message:${messageId}:${postedAtMs}`;
  expect(inbox.spy.evidence).toEqual([objectId]);
  for (const payload of inbox.spy.payloads) {
    expect(payload).not.toContain(secret);
    expect(payload).not.toContain("the release");
  }
  expect((await inbox.list(alice)).payload).toMatchObject({
    messages: [{ text: secret, frees: "the release", answerWhere: "in chat" }],
  });

  inbox.advance(14 * DAY);
  expect((await inbox.list(alice)).payload).toMatchObject({ messages: [] });
  expect(inbox.spy.purged).toEqual([]);
  expect(await inbox.expire()).toBe(1);
  expect(inbox.spy.purged).toEqual([objectId]);
});

test("a post whose grant went stale while it waited in the decision writes nothing", async () => {
  await using inbox = await openInbox("inbox-post-stale");
  await inbox.hub.admin.allowViewer(terms);
  const alice = await browser(inbox.hub);
  const stale = await inbox.hub.hub.postInboxMessage({
    sender: principalOfAlice,
    idempotencyKey: "q-stale",
    terms: {
      repoId: WIDGETS.repoId,
      workId: null,
      kind: "message",
      text: "Asked under a grant revoked before the decision ran?",
      dueAtMs: null,
      frees: null,
      device: null,
      answerWhere: null,
    },
    maxPerHour: MAX_INBOX_POSTS_PER_HOUR,
    verify: () => false,
  });
  expect(stale).toEqual({ ok: false, code: "grant-stale" });
  expect((await inbox.list(alice)).payload).toMatchObject({
    messages: [],
    more: 0,
  });
});

test("a new question is refused with the way to ask it, and nothing of it is stored", async () => {
  await using inbox = await openInbox("inbox-post-question");
  await inbox.hub.admin.allowViewer(terms);
  const alice = await browser(inbox.hub);
  const issued = await tokens(
    inbox.hub,
    alice,
    "issue",
    issue("cli-key", { capabilities: ["work.read", "work.operate"] }),
  );
  const { payloads } = inbox.spy;
  const before = payloads.length;
  for (const headers of [alice, bearer(issued.payload.token)]) {
    const asked = await inbox.post(headers, message({ kind: "question" }));
    expect(asked).toEqual(refused(400, "invalid-request"));
    expect(asked.payload).toMatchObject({
      reason: QUESTION_BELONGS_TO_A_TOPIC,
    });
  }
  expect(QUESTION_BELONGS_TO_A_TOPIC).toContain("jig decision ask");
  expect(payloads).toHaveLength(before);
  expect(inbox.spy.evidence).toEqual([]);
  expect((await inbox.list(alice)).payload).toMatchObject({ messages: [] });
  // It does not count towards the hour either, and its key is still free.
  expect((await inbox.post(alice, message())).status).toBe(200);
});

test("a question that an earlier Hub took stays readable until it expires, and its repeat gets its receipt", async () => {
  await using inbox = await openInbox("inbox-post-old-question");
  await inbox.hub.admin.allowViewer(terms);
  const first = await inbox.post(await browser(inbox.hub), message());
  const { databasePath } = inbox.hub.config;
  await inbox.hub.restart(0, "reconcile", async () => {
    using db = new Database(databasePath);
    db.run(`UPDATE event_record SET body=json_set(body,'$.kind','question')
      WHERE family='inbox-message'`);
  });
  const alice = await browser(inbox.hub);
  const again = await inbox.post(alice, message({ kind: "question" }));
  expect(again.status).toBe(200);
  expect(again.payload).toEqual({
    ...first.payload,
    created: false,
  } as never);
  const old = {
    kind: "question",
    text: "Ship the cache change before the freeze?",
  };
  expect((await inbox.list(alice)).payload).toMatchObject({ messages: [old] });
  inbox.advance(14 * DAY);
  expect((await inbox.list(alice)).payload).toMatchObject({ messages: [] });
  expect(await inbox.expire()).toBe(1);
  expect(await inbox.post(alice, message({ kind: "question" }))).toEqual(
    refused(400, "invalid-request"),
  );
});
