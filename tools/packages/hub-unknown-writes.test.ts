// Scope: a write whose outcome nobody saw, on a whole Hub: it settles by itself
// when GitHub shows it, and otherwise waits for the answer of a person who may
// operate its repository, on the evidence they saw. No write is made twice.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type {
  WriteAnswer,
  WriteCheck,
} from "../../packages/protocol/src/write-check.ts";
import type { ForgeReader } from "../../packages/hub/src/effects/forge-reading.ts";
import {
  ARRIVES_WITHIN_MS,
  FOUND_BY_HUB,
  unknownWrites,
} from "../../packages/hub/src/effects/unknown-writes.ts";
import { startUnknownWrites } from "../../packages/hub/src/program/unknown-writes.ts";
import { attemptOnHub, push, pushed } from "./hub-effects-fixture.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  askSnapshot,
  claimItem,
  enrollHost,
  escalatePush,
} from "./hub-viewer-inbox-fixture.ts";
import {
  ask,
  browser,
  frame,
  principalOfAlice,
  refused,
  terms,
} from "./hub-viewer-requests.ts";
import { ISSUE, openWork, SECRETS, WIDGETS } from "./hub-work-fixture.ts";

const SENT = pushed.observedCommitSha;
const OTHER = "6".repeat(40);
const BRANCH = "topic-write";
const REFS = `repos/${WIDGETS.repoId}/git/matching-refs/heads/${BRANCH}`;
const branchAt = (sha: string) => [
  { ref: `refs/heads/${BRANCH}`, object: { sha } },
];
const BOUNDS = { withinMs: 1_000, signal: new AbortController().signal };

/** A GitHub that gives these answers by path, and none until one is set. */
function github() {
  const shown: Record<string, unknown> = {};
  /** What happens elsewhere while GitHub is read. */
  const meanwhile = { happens: async (): Promise<unknown> => undefined };
  const forge: ForgeReader = {
    rest: async ({ method = "GET", path }) => {
      assert.equal(method, "GET");
      await meanwhile.happens();
      if (path in shown)
        return { ok: true, value: { body: JSON.stringify(shown[path]) } };
      const code = REFS in shown ? "not-found" : "unreachable";
      return { ok: false, failure: { code, reason: "none" } };
    },
  };
  return { shown, forge, meanwhile };
}

/** A Hub whose host lost the answer to its push, and Alice who may settle it. */
async function lostPush(before?: unknown) {
  const scratch = enrollmentScratch();
  const { shown, forge, meanwhile } = github();
  if (before) shown[REFS] = before;
  const hub = await openWork(scratch, { forge });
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
    "offer-write",
    leaseId,
    1,
    BRANCH,
  );
  const { reservationId, inboxItemId } = await escalatePush(
    hub,
    scratch,
    enrolled,
    ISSUE,
    attempt,
    leaseId,
    "write",
    BRANCH,
  );
  const write = await browser(hub);
  const send = (
    kind: string,
    path: string,
    payload: object,
    headers: Record<string, string> = write,
  ) => ask(hub, "feed", path, headers, frame(kind, payload));
  return {
    scratch,
    hub,
    shown,
    meanwhile,
    allow,
    enrolled,
    reservationId,
    effect: () => hub.hub.describedEffect(reservationId),
    held: () => hub.hub.effectStatus(reservationId)?.exclusivityHeld,
    look: (headers?: Record<string, string>) =>
      send(
        "write.check",
        "/feed/write/check",
        { inboxId: inboxItemId },
        headers,
      ),
    async evidence() {
      const { status, payload } = await this.look();
      expect(status).toBe(200);
      return payload as unknown as WriteCheck;
    },
    settle: (
      answer: WriteAnswer,
      evidence: string | null,
      headers?: Record<string, string>,
    ) =>
      send(
        "write.settle",
        "/feed/write/settle",
        { inboxId: inboxItemId, evidence, answer },
        headers,
      ),
    inbox: async () =>
      (
        (await askSnapshot(hub, { views: ["inbox"] })).payload as unknown as {
          readonly inbox: readonly unknown[];
        }
      ).inbox,
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

const wordsOf = async (hub: TestHub, reservationId: string) => {
  const words = await hub.hub.readEffectEvidence(reservationId, 1);
  assert(words.ok && words.value);
  return JSON.parse(new TextDecoder().decode(words.value)) as unknown;
};

test("nobody is asked about a push that GitHub shows", async () => {
  await using on = await lostPush(branchAt(SENT));
  expect(on.effect()).toMatchObject({
    state: "operator-resolved",
    operatorDecision: {
      decision: "applied",
      operatorId: FOUND_BY_HUB,
      appliedEvidence: { proofKind: "commit-sha", targetRef: SENT },
    },
  });
  expect(on.held()).toBe(false);
  expect(await on.inbox()).toEqual([]);
  expect(await wordsOf(on.hub, on.reservationId)).toEqual({
    externalCheckSummary: `GitHub: The branch ${BRANCH} is at commit ${SENT.slice(0, 10)}.`,
  });
});

test("a push that GitHub shows only later settles when somebody opens it", async () => {
  await using on = await lostPush();
  expect(await on.inbox()).toHaveLength(1);
  // GitHub does not answer, so there is nothing to answer on.
  expect(await on.evidence()).toMatchObject({
    state: "waiting",
    shown: null,
    evidence: null,
    answers: [],
  });
  on.shown[REFS] = branchAt(SENT);
  expect(await on.evidence()).toMatchObject({ state: "settled", answers: [] });
  expect(on.effect()).toMatchObject({ state: "operator-resolved" });
  expect(await on.inbox()).toEqual([]);
});

test("a person says that it did not arrive, on what they saw, and is named for it", async () => {
  await using on = await lostPush(branchAt(OTHER));
  const sentAtMs = on.scratch.clock.now();
  const early = await on.evidence();
  expect(early).toMatchObject({
    state: "waiting",
    sent: [
      `Commit ${SENT.slice(0, 10)} to the branch ${BRANCH} of ${WIDGETS.repoId}`,
    ],
    sentAtMs,
    shown: {
      lines: [expect.stringContaining(OTHER.slice(0, 10))],
      url: `https://github.com/${WIDGETS.repoId}/commits/${BRANCH}`,
    },
    answers: [],
    absentFromMs: sentAtMs + ARRIVES_WITHIN_MS,
    machineRevoked: false,
  });
  // The write may still be on its way, and GitHub does not show it.
  for (const answer of ["did-not-arrive", "arrived"] as const)
    expect(await on.settle(answer, early.evidence)).toMatchObject(
      refused(403, "effect-forbidden"),
    );
  on.scratch.advance(ARRIVES_WITHIN_MS);
  const seen = await on.evidence();
  expect(seen).toMatchObject({
    evidence: early.evidence,
    answers: ["did-not-arrive"],
    absentFromMs: null,
  });

  // The branch moves on after they looked, so their answer is to an old view.
  on.shown[REFS] = branchAt("7".repeat(40));
  expect(await on.settle("did-not-arrive", seen.evidence)).toMatchObject(
    refused(409, "stale-revision"),
  );
  expect(on.effect()).toMatchObject({ state: "escalated" });
  expect(on.held()).toBe(true);

  const { evidence } = await on.evidence();
  expect(await on.settle("did-not-arrive", evidence)).toMatchObject({
    status: 200,
    payload: { answer: "did-not-arrive" },
  });
  expect(on.effect()).toMatchObject({
    state: "operator-resolved",
    operatorDecision: { decision: "absent", operatorId: principalOfAlice },
  });
  expect(on.held()).toBe(false);
  expect(await on.inbox()).toEqual([]);
  expect(await wordsOf(on.hub, on.reservationId)).toMatchObject({
    externalCheckSummary: expect.stringContaining("7".repeat(10)),
    destinationExclusionProof: expect.stringMatching(
      /^It was handed over more than 10 minutes .* moves the branch only from where it was/,
    ),
  });
  expect(await on.settle("arrived", evidence)).toMatchObject(
    refused(409, "stale-revision"),
  );
});

test("only a person who operates the repository and sees the machine may look or answer", async () => {
  await using on = await lostPush(branchAt(OTHER));
  on.scratch.advance(ARRIVES_WITHIN_MS);
  const { evidence } = await on.evidence();
  const outside = [403, "outside-scope"] as const;
  const unseen = [404, "not-found"] as const;
  for (const [more, [status, code]] of [
    [{ capabilities: ["work.read", "fleet.read"] }, outside],
    [{ repositories: [SECRETS.repoId] }, unseen],
    [{ fleetScope: "none", capabilities: terms.capabilities }, unseen],
  ] as const) {
    await on.allow(more);
    const headers = await browser(on.hub);
    expect(await on.look(headers)).toMatchObject(refused(status, code));
    expect(await on.settle("did-not-arrive", evidence, headers)).toMatchObject(
      refused(status, code),
    );
  }
  await on.allow();
  // A request that another site made a browser send has no session token.
  const { Origin: _, "X-Jig-Csrf": __, ...bare } = await browser(on.hub);
  expect(on.effect()).toMatchObject({ state: "escalated" });
  expect(await on.settle("did-not-arrive", evidence, bare)).toMatchObject(
    refused(403, "csrf-failed"),
  );
  expect(await on.settle("did-not-arrive", evidence, {})).toMatchObject({
    status: 401,
  });
  expect(on.effect()).toMatchObject({ state: "escalated" });
  expect(on.held()).toBe(true);
});

test("a right that ends while GitHub is read shows and settles nothing", async () => {
  await using on = await lostPush(branchAt(OTHER));
  on.scratch.advance(ARRIVES_WITHIN_MS);
  const { evidence } = await on.evidence();
  const attempts = [
    (headers: Record<string, string>) => on.look(headers),
    (headers: Record<string, string>) =>
      on.settle("did-not-arrive", evidence, headers),
  ];
  for (const attempt of attempts) {
    await on.allow();
    const headers = await browser(on.hub);
    let reads = 0;
    on.meanwhile.happens = async () => {
      reads += 1;
      if (reads === 1) await on.allow({ repositories: [SECRETS.repoId] });
    };
    const answer = await attempt(headers);
    on.meanwhile.happens = async () => undefined;
    expect(reads).toBeGreaterThan(0);
    expect(answer.status).toBe(403);
    expect(JSON.stringify(answer.payload)).not.toContain(BRANCH);
    expect(on.effect()).toMatchObject({ state: "escalated" });
    expect(on.held()).toBe(true);
  }
});

test("a revocation is told, and changes the evidence", async () => {
  await using on = await lostPush(branchAt(OTHER));
  on.scratch.advance(ARRIVES_WITHIN_MS);
  const { evidence } = await on.evidence();
  await on.hub.admin.revokeHost({ hostId: on.enrolled.hostId, actor: "owner" });
  expect(await on.settle("did-not-arrive", evidence)).toMatchObject(
    refused(409, "stale-revision"),
  );
  const now = await on.evidence();
  expect(now).toMatchObject({ machineRevoked: true });
  expect(await on.settle("did-not-arrive", now.evidence)).toMatchObject({
    status: 200,
  });
});

/** A real ledger whose push may lose its answer, and what the Hub makes of it. */
async function lostOnLedger(arrives: boolean) {
  const on = await attemptOnHub({ realTime: true });
  const refs = `repos/${push.target.repo}/git/matching-refs/heads/${push.target.branch}`;
  const show = (sha: string) => {
    on.github[refs] = [
      { ref: `refs/heads/${push.target.branch}`, object: { sha } },
    ];
  };
  const send = async () => {
    on.destination.send("push");
    return { applied: pushed };
  };
  const ledger = on.open();
  await ledger.perform(on.lease, push, async () => {
    if (arrives) await send();
    throw new Error("the answer is lost");
  });
  const id = ledger.history("work-1", 1).at(-1)?.reservationId;
  assert(id);
  expect(on.hub.hub.effectStatus(id)?.state).toBe("escalated");
  return {
    on,
    id,
    show,
    push: () => ledger.perform(on.lease, push, send),
    writes: unknownWrites({
      hub: on.hub.hub,
      forge: {
        rest: async ({ path }) =>
          path in on.github
            ? { ok: true, value: { body: JSON.stringify(on.github[path]) } }
            : { ok: false, failure: { code: "not-found", reason: "none" } },
      },
      now: () => on.scratch.clock.now() + ARRIVES_WITHIN_MS,
    }),
    async [Symbol.asyncDispose]() {
      ledger[Symbol.dispose]();
      await on[Symbol.asyncDispose]();
    },
  };
}

test("a push that did arrive is never made again", async () => {
  await using lost = await lostOnLedger(true);
  lost.show(SENT);
  expect(await lost.writes.again(lost.id, BOUNDS)).toBe(true);
  expect(await lost.writes.again(lost.id, BOUNDS)).toBe(false);
  for (const _ of [1, 2, 3]) await lost.push();
  expect(lost.on.destination.sent()).toEqual(["push"]);
});

test("a push that a person found missing is made once, however often they answer", async () => {
  await using lost = await lostOnLedger(false);
  lost.show(OTHER);
  await lost.push();
  expect(lost.on.destination.sent()).toEqual([]);
  const seen = await lost.writes.check(lost.id, BOUNDS);
  assert(seen?.evidence);
  const { evidence } = seen;
  const answer = (may: boolean) =>
    lost.writes.answer(
      {
        reservationId: lost.id,
        evidence,
        answer: "did-not-arrive",
        operatorId: "front:alice",
      },
      () => may,
      BOUNDS,
    );
  // The right to answer ended while GitHub was read.
  expect(await answer(false)).toEqual({ ok: false, code: "effect-forbidden" });
  const answers = await Promise.all([answer(true), answer(true)]);
  expect(answers.filter(({ ok }) => ok)).toHaveLength(1);
  for (const _ of [1, 2, 3]) await lost.push();
  expect(lost.on.destination.sent()).toEqual(["push"]);
});

test("the Hub looks again by itself, ever more seldom, and stops with the program", async () => {
  await using lost = await lostOnLedger(true);
  let atMs = 0;
  let looks = 0;
  const found: string[] = [];
  const passes = Promise.withResolvers<void>();
  const loop = startUnknownWrites({
    storage: lost.on.hub.hub,
    writes: {
      again: async (id, bounds) => {
        looks += 1;
        return await lost.writes.again(id, bounds);
      },
    },
    clock: {
      monotonicMs: () => atMs,
      async sleep(ms, signal) {
        atMs += ms;
        if (atMs === 60 * 60_000) lost.show(SENT);
        if (atMs > 180 * 60_000) {
          passes.resolve();
          await new Promise((resolve) =>
            signal?.addEventListener("abort", resolve, { once: true }),
          );
        }
        return signal?.aborted ? "aborted" : "elapsed";
      },
    },
    onFound: (id) => found.push(id),
    onDefect: () => assert.fail("a look failed"),
  });
  await passes.promise;
  await loop[Symbol.asyncDispose]();
  expect(found).toEqual([lost.id]);
  expect(looks).toBeLessThan(10);
  expect(lost.on.hub.hub.escalatedEffects()).toEqual([]);
});

test("however many writes wait, each gets its look", async () => {
  const waiting = Array.from({ length: 35 }, (_, at) => `write-${at}`);
  const looks = new Map<string, number>();
  let atMs = 0;
  const passes = Promise.withResolvers<void>();
  const loop = startUnknownWrites({
    storage: {
      escalatedEffects: () => waiting,
      forgetSettledTexts: async () => undefined,
    },
    writes: {
      again: async (id) => {
        looks.set(id, (looks.get(id) ?? 0) + 1);
        return false;
      },
    },
    clock: {
      monotonicMs: () => atMs,
      async sleep(ms, signal) {
        atMs += ms;
        if (atMs > 4 * 60_000) {
          passes.resolve();
          await new Promise((resolve) =>
            signal?.addEventListener("abort", resolve, { once: true }),
          );
        }
        return signal?.aborted ? "aborted" : "elapsed";
      },
    },
    onFound: () => assert.fail("nothing was found"),
    onDefect: () => assert.fail("a look failed"),
  });
  await passes.promise;
  await loop[Symbol.asyncDispose]();
  expect([...looks.keys()].toSorted()).toEqual(waiting.toSorted());
});

test("a text that cannot be removed keeps no write from its look, nor the other way round", async () => {
  const done: string[] = [];
  const passes = Promise.withResolvers<void>();
  const loop = startUnknownWrites({
    storage: {
      escalatedEffects: () => ["write-1"],
      forgetSettledTexts: async () => {
        done.push("removal");
        throw new Error("the store is away");
      },
    },
    writes: {
      again: async () => {
        done.push("look");
        throw new Error("the look failed");
      },
    },
    clock: {
      monotonicMs: () => 0,
      async sleep(_, signal) {
        passes.resolve();
        await new Promise((resolve) =>
          signal?.addEventListener("abort", resolve, { once: true }),
        );
        return "aborted";
      },
    },
    onFound: () => assert.fail("nothing was found"),
    onDefect: () => done.push("defect"),
  });
  await passes.promise;
  await loop[Symbol.asyncDispose]();
  expect(done).toEqual(["look", "defect", "removal", "defect"]);
});
