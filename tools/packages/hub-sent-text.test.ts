// Scope: the text of a pull request whose outcome nobody saw, from the host that
// sent it to the person who has to compare it: bounded, for nobody else, gone
// once the write is settled, and missing without harm where one side is older.
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  excerptOf,
  isSentTextReply,
  SENT_TEXT_LENGTH,
  SENT_TEXT_PATH,
  type SentText,
} from "../../packages/protocol/src/sent-text.ts";
import {
  WRITE_ROUTES,
  WRITE_TEXT_HEADER,
} from "../../packages/protocol/src/write-check.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import { ARRIVES_WITHIN_MS } from "../../packages/hub/src/effects/unknown-writes.ts";
import { visibleSentText } from "../../packages/hub/src/viewer/write-actions.ts";
import {
  type LedgerParts,
  openLedger,
  PATCH,
  pullRequest,
  push,
  pushed,
} from "./hub-effects-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { claimItem, enrollHost } from "./hub-viewer-inbox-fixture.ts";
import { ask, browser, frame, terms } from "./hub-viewer-requests.ts";
import { ISSUE, openWork, SECRETS, WIDGETS } from "./hub-work-fixture.ts";

const BRANCH = "topic-text";
const TITLE = "Explain the zebra crossing";
const BODY = "Walk over it.\n\n<!-- jig:hidden -->\nThen stop.";
const digestOf = (value: string) =>
  digestBytes(new TextEncoder().encode(value));
const ASKS = { [WRITE_TEXT_HEADER]: "1" };

/** A Hub whose host lost the answer to its pull request. */
async function lostPull({
  title = TITLE,
  body = BODY,
  sentText = () => excerptOf(title, body),
  wrap,
}: {
  title?: string;
  body?: string;
  sentText?: () => SentText | undefined;
  wrap?: LedgerParts["wrap"];
} = {}) {
  const scratch = enrollmentScratch();
  const hub = await openWork(scratch, {
    forge: {
      rest: async () => ({ ok: true, value: { body: "[]" } }),
    },
  });
  const allow = (more: object = {}) =>
    hub.admin.allowViewer({
      ...terms,
      capabilities: [...terms.capabilities, "fleet.read"],
      fleetScope: "all",
      ...more,
    });
  await allow();
  const enrolled = await enrollHost(hub, scratch);
  const leaseId = "1".repeat(32);
  const { attempt } = await claimItem(
    hub,
    scratch,
    enrolled,
    ISSUE,
    "offer-text",
    leaseId,
    1,
    BRANCH,
  );
  await enrolled.report({
    idempotencyKey: "proposal-text",
    workId: ISSUE,
    attempt,
    leaseId,
    resultKind: "proposal",
    outcome: "proposed",
    evidenceRevision: 1,
    completedAtMs: scratch.clock.now(),
    patchDigest: PATCH,
  });
  const lost: unknown[] = [];
  const onTextLost = (_: unknown, error: unknown) => lost.push(error);
  const ledger = openLedger(
    join(scratch.directory, "host"),
    "hub",
    scratch.clock.now,
    { sentText, onTextLost, ...(wrap ? { wrap } : {}) },
  );
  const lease = {
    workId: ISSUE,
    attempt,
    leaseId,
    grantRevision: 1,
    evidenceRevision: 1,
  };
  const repo = WIDGETS.repoId;
  await ledger.perform(
    lease,
    { ...push, target: { ...push.target, repo, branch: BRANCH } },
    async () => ({ applied: pushed }),
  );
  await ledger.perform(
    lease,
    {
      ...pullRequest,
      target: {
        ...pullRequest.target,
        repo,
        headBranch: BRANCH,
        titleDigest: digestOf(title),
        bodyDigest: digestOf(body),
      },
    },
    () => {
      throw new Error("the answer is lost");
    },
  );
  const last = ledger.history(ISSUE, attempt).at(-1);
  assert(last?.reservationId && last.invocationId);
  const { reservationId, invocationId } = last;
  expect(hub.hub.effectStatus(reservationId)?.state).toBe("escalated");
  const inboxId = `effect:${reservationId}`;
  const look = async (more: Record<string, string> = ASKS) => {
    const headers = { ...(await browser(hub)), ...more };
    const path = "/feed/write/check";
    return ask(hub, "feed", path, headers, frame("write.check", { inboxId }));
  };
  return {
    scratch,
    hub,
    allow,
    /** Why the host could not hand its text over. */
    lost,
    reservationId,
    look,
    text: async () =>
      ((await look()).payload as unknown as { text?: SentText | null }).text,
    /** Send a text again, as the host of the write. */
    tell: (again: SentText, asInvocation = invocationId) =>
      ledger.hub.sentText({
        reservationId,
        invocationId: asInvocation,
        sent: again,
      }),
    async settle() {
      scratch.advance(ARRIVES_WITHIN_MS);
      const { evidence } = (await look()).payload as unknown as {
        evidence: string;
      };
      const answer = { inboxId, evidence, answer: "did-not-arrive" };
      const reply = await ask(
        hub,
        "feed",
        "/feed/write/settle",
        await browser(hub),
        frame("write.settle", answer),
      );
      expect(reply.status).toBe(200);
    },
    async [Symbol.asyncDispose]() {
      ledger[Symbol.dispose]();
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

test("the card gets the text that was sent, without the marks hidden in it", async () => {
  await using on = await lostPull();
  const { status, payload } = await on.look();
  expect(status).toBe(200);
  expect(payload).toMatchObject({
    state: "waiting",
    text: { title: TITLE, text: "Walk over it.\n\n\nThen stop.", cut: false },
  });
  // A page of an earlier release refuses a field that it does not know.
  const older = await on.look({});
  expect(older.payload).toMatchObject({ state: "waiting" });
  expect(older.payload).not.toHaveProperty("text");
});

test("a long text is cut, and both sides keep the bound", async () => {
  const body = "z".repeat(SENT_TEXT_LENGTH - 1) + "😀".repeat(4_000);
  await using on = await lostPull({ body });
  expect(await on.text()).toEqual({
    title: TITLE,
    text: "z".repeat(SENT_TEXT_LENGTH - 1),
    cut: true,
  });
  await expect(
    on.tell({
      title: TITLE,
      text: "z".repeat(SENT_TEXT_LENGTH + 1),
      cut: true,
    }),
  ).rejects.toMatchObject({ code: "invalid-request" });
});

test("who may not see the write gets nothing of its text", async () => {
  await using on = await lostPull();
  for (const more of [
    { capabilities: ["work.read", "fleet.read"] },
    { repositories: [SECRETS.repoId] },
    { fleetScope: "none", capabilities: terms.capabilities },
  ]) {
    await on.allow(more);
    const answer = await on.look();
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(answer)).not.toContain("zebra");
  }
});

test("the first text of a write stays, and only a text that fits it is taken", async () => {
  await using on = await lostPull();
  await on.tell(excerptOf(TITLE, BODY));
  const refused = { code: "reconciliation-proof-invalid" };
  for (const other of [
    excerptOf(TITLE, "Something else."),
    excerptOf("Another title", BODY),
    excerptOf(null, BODY),
    { ...excerptOf(TITLE, BODY), cut: true },
    // Only what reaches its bound can have been cut.
    { title: TITLE, text: "Something else.", cut: true },
    { title: "Another title", text: "z".repeat(SENT_TEXT_LENGTH), cut: true },
  ])
    await expect(on.tell(other)).rejects.toMatchObject(refused);
  expect(await on.text()).toMatchObject({ title: TITLE, cut: false });
});

test("the text goes once the write is settled, and the words of the decision stay", async () => {
  await using on = await lostPull();
  // Nothing goes while a person is still asked.
  await on.hub.hub.forgetSettledTexts();
  expect(await on.text()).toBeDefined();
  await on.settle();
  expect(await on.text()).toBeUndefined();
  // Before the purge runs, a settled write or another attempt gets reconciliation-proof-invalid.
  await expect(on.tell(excerptOf(TITLE, BODY))).rejects.toMatchObject({
    code: "reconciliation-proof-invalid",
  });
  await expect(
    on.tell(excerptOf(TITLE, BODY), "f".repeat(32)),
  ).rejects.toMatchObject({
    code: "reconciliation-proof-invalid",
  });
  const kept = (revision: number) =>
    on.hub.hub.readEffectEvidence(on.reservationId, revision);
  expect(await kept(1)).toMatchObject({
    ok: true,
    value: expect.any(Uint8Array),
  });
  await on.hub.hub.forgetSettledTexts();
  await on.hub.hub.forgetSettledTexts();
  expect(await kept(1)).toEqual({ ok: true, value: undefined });
  expect(await kept(2)).toMatchObject({
    ok: true,
    value: expect.any(Uint8Array),
  });
  await expect(on.tell(excerptOf(TITLE, BODY))).rejects.toMatchObject({
    code: "reconciliation-proof-invalid",
  });
});

test("the words of a decision on a write without a text are no text", async () => {
  await using on = await lostPull({ sentText: () => undefined });
  expect(await on.text()).toBeNull();
  expect(on.lost).toEqual([]);
  await on.settle();
  await on.hub.hub.forgetSettledTexts();
  expect(
    await on.hub.hub.readEffectEvidence(on.reservationId, 1),
  ).toMatchObject({ ok: true, value: expect.any(Uint8Array) });
});

test("the database keeps only the digest of a text", async () => {
  await using on = await lostPull();
  expect(await on.text()).toMatchObject({ title: TITLE });
  const { directory } = on.scratch;
  const files = readdirSync(directory).filter((name) =>
    name.startsWith("hub.sqlite"),
  );
  expect(files.length).toBeGreaterThan(0);
  for (const name of files)
    expect(readFileSync(join(directory, name)).includes("zebra")).toBe(false);
});

test("a damaged record of the text keeps no write from its escalation", async () => {
  await using on = await lostPull({
    sentText: () => {
      throw new Error("the record is damaged");
    },
  });
  expect((await on.look()).payload).toMatchObject({
    state: "waiting",
    text: null,
  });
  expect(on.lost).toMatchObject([{ message: "the record is damaged" }]);
});

test.each([
  new HubRefusal("not-found", "refused"),
  new HubRefusal("hub-busy", "refused"),
  new HubRefusal("reconciliation-proof-invalid", "refused"),
  new TypeError("a defect"),
])(
  "a text that ends in %s keeps no write from its escalation",
  async (error) => {
    await using on = await lostPull({
      wrap: (hub) => ({
        ...hub,
        sentText: async () => {
          throw error;
        },
      }),
    });
    const { payload } = await on.look();
    expect(payload).toMatchObject({ state: "waiting", text: null });
    expect(on.lost).toEqual([error]);
  },
);

test("the answer with a text is one that the page takes, and an odd one is not", () => {
  const { check } = WRITE_ROUTES["write.check"].replies[0] ?? {};
  assert(check);
  const reply = (payload: object) => ({
    kind: "write.check",
    v: 1,
    id: "a",
    replyTo: "b",
    payload: {
      grantRevision: 1,
      grantExpiresAtMs: 1,
      serverTimeMs: 1,
      state: "waiting",
      sent: [],
      sentAtMs: null,
      shown: null,
      evidence: null,
      answers: [],
      absentFromMs: null,
      machineRevoked: false,
      ...payload,
    },
  });
  expect(check(reply({}))).toBe(true);
  expect(check(reply({ text: excerptOf(TITLE, "") }))).toBe(true);
  expect(check(reply({ text: null }))).toBe(true);
  expect(check(reply({ text: { title: TITLE } }))).toBe(false);
  expect(isSentTextReply({ kind: "effect.sent-text" })).toBe(false);
  expect(SENT_TEXT_PATH).toStartWith("/v1/effect/");
});

test("lone surrogates in a sent text are refused as invalid-request, not internal-defect", async () => {
  await using on = await lostPull();
  for (const bad of [
    { title: TITLE, text: "a\ud800b", cut: false },
    { title: "a\ud800b", text: "ok", cut: false },
    { title: TITLE, text: "\udc00", cut: false },
  ])
    await expect(on.tell(bad)).rejects.toMatchObject({
      code: "invalid-request",
    });
  // A short text ending in a lone high surrogate is not silently cut.
  expect(excerptOf(null, "ok\ud800")).toEqual({
    title: null,
    text: "ok\ud800",
    cut: false,
  });
});

async function reservedUnconsumed() {
  const scratch = enrollmentScratch();
  const hub = await openWork(scratch, {
    forge: { rest: async () => ({ ok: true, value: { body: "[]" } }) },
  });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: [...terms.capabilities, "fleet.read"],
    fleetScope: "all",
  });
  const enrolled = await enrollHost(hub, scratch);
  const leaseId = "2".repeat(32);
  const { attempt } = await claimItem(
    hub,
    scratch,
    enrolled,
    ISSUE,
    "offer-unconsumed",
    leaseId,
    1,
    BRANCH,
  );
  await enrolled.report({
    idempotencyKey: "proposal-unconsumed",
    workId: ISSUE,
    attempt,
    leaseId,
    resultKind: "proposal",
    outcome: "proposed",
    evidenceRevision: 1,
    completedAtMs: scratch.clock.now(),
    patchDigest: PATCH,
  });
  let reservedId = "";
  const ledger = openLedger(
    join(scratch.directory, "host"),
    "hub",
    scratch.clock.now,
    {
      wrap: (inner) => ({
        ...inner,
        reserve: async (payload, signal) => {
          const reply = await inner.reserve(payload, signal);
          if (payload.effectKind === "forge.write")
            reservedId = reply.reservationId;
          return reply;
        },
        consume: async (payload) => {
          if (payload.reservationId === reservedId)
            throw new Error("stopped before consume");
          return inner.consume(payload);
        },
        abandon: async () => undefined,
      }),
    },
  );
  const lease = {
    workId: ISSUE,
    attempt,
    leaseId,
    grantRevision: 1,
    evidenceRevision: 1,
  };
  await ledger.perform(
    lease,
    {
      ...push,
      target: { ...push.target, repo: WIDGETS.repoId, branch: BRANCH },
    },
    async () => ({ applied: pushed }),
  );
  await ledger
    .perform(
      lease,
      {
        ...pullRequest,
        target: {
          ...pullRequest.target,
          repo: WIDGETS.repoId,
          headBranch: BRANCH,
          titleDigest: digestOf(TITLE),
          bodyDigest: digestOf(BODY),
        },
      },
      async () => {
        throw new Error("should not reach write");
      },
    )
    .catch(() => undefined);
  assert(reservedId);
  return {
    hub,
    hostId: enrolled.hostId,
    reservedId,
    async [Symbol.asyncDispose]() {
      ledger[Symbol.dispose]();
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

test("an unconsumed reservation of a revoked host sends no text field", async () => {
  await using on = await reservedUnconsumed();
  await on.hub.admin.revokeHost({ hostId: on.hostId, actor: "owner" });
  expect(on.hub.hub.effectStatus(on.reservedId)?.state).toBe("escalated");
  expect(await on.hub.hub.readSentText(on.reservedId)).toBeUndefined();
  const reply = await ask(
    on.hub,
    "feed",
    "/feed/write/check",
    { ...(await browser(on.hub)), ...ASKS },
    frame("write.check", { inboxId: `effect:${on.reservedId}` }),
  );
  expect(reply.status).toBe(200);
  expect(reply.payload).toMatchObject({ state: "waiting", sentAtMs: null });
  expect(reply.payload).not.toHaveProperty("text");
});
test("literal unclosed or code-quoted HTML comments stay in the shown text", async () => {
  for (const [body, expected] of [
    [
      "Handle `<!--` tokens.\n\nAll tests pass.",
      "Handle `<!--` tokens.\n\nAll tests pass.",
    ],
    [
      "Use <!-- to start.\n\nAll tests pass.",
      "Use <!-- to start.\n\nAll tests pass.",
    ],
    [
      "```html\n<!-- kept -->\n```\n<!-- gone -->\nAfter.",
      "```html\n<!-- kept -->\n```\n\nAfter.",
    ],
  ] as const) {
    await using on = await lostPull({ body });
    expect(await on.text()).toEqual({
      title: TITLE,
      text: expected,
      cut: false,
    });
  }
});

test("fenced code inside blockquotes and lists keeps comments, and cut stays set on unclosed tails", () => {
  for (const [text, expected] of [
    [
      "> ```html\n> <!-- kept -->\n> ```\n<!-- gone -->\nAfter.",
      "> ```html\n> <!-- kept -->\n> ```\n\nAfter.",
    ],
    [
      "> ```\n> <!-- kept -->\n<!-- gone -->\nAfter.",
      "> ```\n> <!-- kept -->\n\nAfter.",
    ],
    [
      "- ```html\n  <!-- kept -->\n  ```\n<!-- gone -->\nAfter.",
      "- ```html\n  <!-- kept -->\n  ```\n\nAfter.",
    ],
    [
      "- item\n  - sub\n\n    ```html\n    <!-- kept -->\n    ```\n<!-- gone -->\nAfter.",
      "- item\n  - sub\n\n    ```html\n    <!-- kept -->\n    ```\n\nAfter.",
    ],
  ] as const) {
    expect(visibleSentText({ title: TITLE, text, cut: false })).toEqual({
      title: TITLE,
      text: expected,
      cut: false,
    });
  }
  // An unclosed `<!--` at the excerpt boundary keeps both its text and `cut: true`.
  const prefix = `${"r".repeat(1_994)}\n\n<!--`;
  expect(visibleSentText({ title: null, text: prefix, cut: true })).toEqual({
    title: null,
    text: prefix,
    cut: true,
  });
});
