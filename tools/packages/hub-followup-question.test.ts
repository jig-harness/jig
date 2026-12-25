// Scope: a question that the follow-up of a merge asks a person through the Hub
// (docs/adr/ADR-0036): an answer that holds, or leaves the next step to a
// person, starts no further follow-up and says so in Work; one that asks for
// another try passes the chosen option on.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { expect, test } from "bun:test";
import { startFollowups } from "../../packages/hub/src/program/followups.ts";
import { offerToHost } from "../../packages/hub/src/program/host-choice.ts";
import type { PullOfferOptions } from "../../packages/hub/src/program/pull-offers.ts";
import type {
  ParkedDecision,
  ViewerInboxItem,
  WorkShowReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { asked, questionOf } from "./hub-question-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { pullOnHub, ROUND } from "./hub-rounds-fixture.ts";
import {
  merged,
  openTakeover,
  PULL_WORK,
  REPO,
} from "./hub-takeover-fixture.ts";
import { asAlice, ask, browser, frame, terms } from "./hub-viewer-requests.ts";

const CARRIES = {
  takenOverPulls: true,
  questions: true,
  followupQuestions: true,
};

/** A question whose options say what follows each of them. */
const choices = (): ParkedDecision => {
  const { call, ...rest } = questionOf();
  const option = (id: string, next?: "pass" | "hold" | "person") => ({
    id,
    name: `Option ${id}`,
    summary: `What ${id} leads to.`,
    pay: ["Time."],
    ...(next ? { next } : {}),
  });
  return {
    ...rest,
    call: {
      ...call,
      question: "Should the follow-up close the issue now?",
      options: [
        option("A"),
        option("B", "pass"),
        option("H", "hold"),
        option("P", "person"),
      ],
    },
  };
};

async function mergedPull() {
  const verified: string[] = [];
  const on = await openTakeover({
    dashboardApprovalHosts: verified,
    agentQuestions: () => true,
  });
  await on.takeOver();
  await on.read({ more: merged });
  const { hostId } = on.host();
  verified.push(hostId);
  await on.hub.admin.allowViewer({
    ...terms,
    repositories: [REPO],
    capabilities: [...terms.capabilities, "fleet.read"],
    fleetScope: "all",
  });
  const poll = async (carries: object = CARRIES) =>
    (await on.feed.poll(null, carries)).events.flatMap((event) =>
      event.kind === "work.offered" ? [event.payload] : [],
    );
  /** The offer of the follow-up, as a host that says `carries` is served it. */
  async function offered(carries: object = CARRIES) {
    expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
    const [offer] = await poll(carries);
    assert(offer, "no follow-up is offered");
    return offer;
  }
  async function claimed(carries: object = CARRIES) {
    const offer = await offered(carries);
    const lease = await on.claim(PULL_WORK, carries);
    assert(typeof lease !== "string", String(lease));
    return { lease, offer };
  }
  type Lease = Awaited<ReturnType<typeof claimed>>["lease"];
  type End =
    | { readonly outcome: "asked"; readonly question: ParkedDecision }
    | { readonly outcome: "failed"; readonly summary: string };
  const report = async (lease: Lease, payload: End) =>
    expect(
      await on.store().recordWorkResult({
        id: `result-${lease.leaseId}`,
        hostId,
        authorityGeneration: 1,
        nowMs: on.scratch.clock.now(),
        verifiedHosts: verified,
        result: {
          ...lease,
          idempotencyKey: `result-${lease.leaseId}`,
          resultKind: "terminal",
          completedAtMs: on.scratch.clock.now(),
          ...payload,
        },
      }),
    ).toMatchObject({ ok: true });
  const waiting = async () => {
    const reply = await ask(
      on.hub,
      "feed",
      "/feed/snapshot",
      { ...(await browser(on.hub)), "x-jig-hub-questions": "1" },
      frame("viewer.snapshot", { views: ["work", "inbox"] }),
    );
    expect(reply.status).toBe(200);
    return (
      reply.payload as unknown as { inbox: ViewerInboxItem[] }
    ).inbox.find(({ category }) => category === "needs-decision");
  };
  async function row() {
    const { status, payload } = await ask(
      on.hub,
      "feed",
      "/feed/work/show",
      { ...asAlice, "x-jig-shown-occurrence": "1" },
      frame("work.show", { workId: PULL_WORK }),
    );
    expect(status).toBe(200);
    return (payload as unknown as WorkShowReply["payload"]).row;
  }
  return {
    ...on,
    verified,
    poll,
    offered,
    claimed,
    report,
    waiting,
    ask: async (lease: Lease, question = choices()) =>
      report(lease, { outcome: "asked", question }),
    /** What Alice asks of the row that she sees. */
    async request(kind: "release" | "retry", more: object = {}) {
      const { evidenceRevision, attempt } = await row();
      const reply = await ask(
        on.hub,
        "feed",
        `/feed/requests/${kind}`,
        await browser(on.hub),
        frame(`work.${kind}`, {
          workId: PULL_WORK,
          expectedEvidenceRevision: evidenceRevision,
          idempotencyKey: randomBytes(8).toString("hex"),
          ...(kind === "retry" ? { attempt } : {}),
          ...more,
        }),
      );
      expect(reply).toMatchObject({ status: 200 });
    },
    row,
    async answer(option: string, note?: string) {
      const card = (await waiting())?.decision;
      assert(card, "no question waits");
      const { occurrenceId, questionDigest } = card;
      return ask(
        on.hub,
        "feed",
        "/feed/work/answer",
        await browser(on.hub),
        frame("work.answer", {
          workId: PULL_WORK,
          expectedOccurrenceId: occurrenceId,
          questionDigest,
          option,
          ...(note ? { note } : {}),
          idempotencyKey: randomBytes(8).toString("hex"),
        }),
      );
    },
  };
}

test("a follow-up may ask, its question waits in the Inbox, and no follow-up starts meanwhile", async () => {
  await using on = await mergedPull();
  const { lease, offer } = await on.claimed();
  expect(offer).toMatchObject({ mayAsk: true });
  expect(offer).not.toHaveProperty("answers");
  await on.ask(lease);
  expect(on.followups()).toEqual([]);
  expect(await on.offer("offerFollowup")).toMatchObject({ ok: false });
  expect(await on.waiting()).toMatchObject({
    workId: PULL_WORK,
    repoId: REPO,
    category: "needs-decision",
    decision: {
      receiver: `followup@${REPO}#7`,
      destination: { kind: "pull", repoId: REPO, prNumber: 7 },
      answerTo: "hub",
    },
  });
  expect((await on.row()).reason).toContain(
    "Its follow-up waits for a person's answer.",
  );
  // The merge is final, so later reads and passes leave the question.
  await on.read({ more: merged });
  await on.store().endQuestions();
  await on.hub.restart();
  await on.store().endQuestions();
  expect(await on.waiting()).toBeDefined();
}, 60_000);

test.each([
  ["its labels change", { labels: ["later"], more: merged }],
  ["its title changes", { more: { ...merged, title: "Another title" } }],
] as const)(
  "a follow-up's question can still be answered after %s",
  async (_what, shown) => {
    await using on = await mergedPull();
    await on.ask((await on.claimed()).lease);
    await on.read(shown);
    await on.store().endQuestions();
    expect((await on.answer("A")).status).toBe(200);
    expect((await on.offered()).answers).toMatchObject([{ option: "A" }]);
  },
  60_000,
);

test.each([
  ["H", "who chose to wait"],
  ["P", "who takes the next step"],
] as const)(
  "option %s starts no further follow-up until a person releases it, and Work says so",
  async (option, receipt) => {
    await using on = await mergedPull();
    const { lease } = await on.claimed();
    await on.ask(lease);
    expect((await on.answer(option)).status).toBe(200);

    for (let look = 0; look < 2; look += 1) {
      expect(on.followups()).toEqual([]);
      expect(await on.offer("offerFollowup")).toMatchObject({ ok: false });
      await on.hub.restart();
      on.scratch.advance(24 * 60 * 60_000);
      await on.read({ more: merged });
    }
    expect(await on.waiting()).toBeUndefined();
    const row = await on.row();
    expect(row.reason).toContain(receipt);
    expect(row.reason).toContain("until the hold or stop is released");
    expect(row.blockerKinds).toContain("hold");
    const [hold, ...others] = row.holds ?? [];
    assert(hold);
    expect(others).toEqual([]);
    expect(hold).toMatchObject({ kind: "hold", placedBy: "viewer" });

    // The release is the person's own word that a follow-up may go on.
    await on.request("release", { holdId: hold.holdId });
    expect(on.followups()).toEqual([PULL_WORK]);
    expect(await on.offered()).toMatchObject({
      answers: [{ option, decidedBy: "person" }],
    });
  },
  60_000,
);

test.each(["A", "B"])(
  "option %s, which asks for another try, passes the choice and the note on",
  async (option) => {
    await using on = await mergedPull();
    const { lease } = await on.claimed();
    await on.ask(lease);
    expect((await on.answer(option, "Close it.")).status).toBe(200);
    expect(on.followups()).toEqual([PULL_WORK]);
    expect((await on.row()).reason).toContain(
      "whose answer goes to the next attempt",
    );
    const next = await on.claimed();
    expect(next.offer).toMatchObject({
      mayAsk: true,
      answers: [
        {
          question: choices(),
          option,
          note: "Close it.",
          decidedBy: "person",
          withinOrder: true,
        },
      ],
    });
    expect(next.offer.target).toMatchObject({ targetKind: "followup" });
    await on.complete(next.lease);
    expect(on.followups()).toEqual([]);
  },
  60_000,
);

test("a question costs no try, and its answer stays through the tries that fail after it", async () => {
  await using on = await mergedPull();
  const failed = { outcome: "failed", summary: "The agent ended." } as const;
  await on.report((await on.claimed()).lease, failed);
  await on.report((await on.claimed()).lease, failed);
  await on.ask((await on.claimed()).lease);
  await on.answer("B");
  const last = await on.claimed();
  expect(last.offer.answers).toMatchObject([{ option: "B" }]);
  await on.report(last.lease, failed);
  // Three tries failed, and a person asks for one more.
  expect(on.followups()).toEqual([]);
  await on.request("retry");
  const more = await on.claimed();
  expect(more.offer.answers).toMatchObject([{ option: "B" }]);
  // It asks as well: the try that the person gave is not lost with it.
  await on.ask(more.lease, asked("Which label stays?", choices()));
  await on.answer("A");
  const { offer } = await on.claimed();
  expect(offer.answers).toMatchObject([{ option: "B" }, { option: "A" }]);
  // Twice is all that a follow-up may ask.
  expect(offer).not.toHaveProperty("mayAsk");
}, 60_000);

test("an attempt that never started after the answer does not use up the try that the question gave back", async () => {
  await using on = await mergedPull();
  const failed = { outcome: "failed", summary: "The agent ended." } as const;
  for (let tries = 0; tries < 3; tries += 1)
    await on.report((await on.claimed()).lease, failed);
  await on.request("retry");
  await on.ask((await on.claimed()).lease);
  await on.answer("B");
  const { lease } = await on.claimed();
  expect(
    await on.store().releaseLease({
      workId: lease.workId,
      attempt: lease.attempt,
      leaseId: lease.leaseId,
      hostId: on.host().hostId,
      authorityGeneration: 1,
      reason: "runner-budget-exhausted",
      nowMs: on.scratch.clock.now(),
      id: "release-unstarted",
    }),
  ).toMatchObject({ ok: true });
  const last = await on.claimed();
  expect(last.offer.answers).toMatchObject([{ option: "B" }]);
  await on.report(last.lease, failed);
  expect(on.followups()).toEqual([]);
}, 60_000);

test("a follow-up that machines refuse at the source three times after its answer reaches a person", async () => {
  await using on = await mergedPull();
  await on.ask((await on.claimed()).lease);
  await on.answer("B");
  for (let ends = 0; ends < 3; ends += 1) {
    expect(on.followups()).toEqual([PULL_WORK]);
    const { lease } = await on.claimed();
    on.scratch.advance(1_000);
    expect(
      await on.store().releaseLease({
        workId: lease.workId,
        attempt: lease.attempt,
        leaseId: lease.leaseId,
        hostId: on.host().hostId,
        authorityGeneration: 1,
        reason: "source-ineligible",
        nowMs: on.scratch.clock.now(),
        id: `release-refused-${ends}`,
      }),
    ).toMatchObject({ ok: true });
    on.scratch.advance(6 * 60_000);
  }
  expect(on.followups()).toEqual([]);
  expect((await on.row()).reason).toContain(
    "Machines keep finding the issue of its follow-up held or closed",
  );
}, 60_000);

test("a third question of a follow-up is a failed attempt that keeps its words", async () => {
  await using on = await mergedPull();
  for (const text of ["First one?", "Second one?"]) {
    await on.ask((await on.claimed()).lease, asked(text, choices()));
    await on.answer("A");
  }
  await on.ask((await on.claimed()).lease, asked("Third one?", choices()));
  expect(await on.waiting()).toBeUndefined();
  expect((await on.row()).reason).toContain("Third one?");
  expect(on.followups()).toEqual([PULL_WORK]);
}, 60_000);

test("a host that does not carry a follow-up's questions is told nothing, and gets no answered one", async () => {
  await using on = await mergedPull();
  const older = { takenOverPulls: true, questions: true };
  const { lease, offer } = await on.claimed(older);
  expect(offer).not.toHaveProperty("mayAsk");
  await on.ask(lease);
  await on.answer("A");
  expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
  expect(await on.poll(older)).toEqual([]);
  expect(await on.poll()).toMatchObject([{ answers: [{ option: "A" }] }]);
}, 60_000);

test("the Hub looks for a host that reads the answer of a follow-up", async () => {
  await using on = await mergedPull();
  await on.ask((await on.claimed()).lease);
  await on.answer("A");
  const offer = async (carries: object) => {
    await on.poll(carries);
    return offerToHost(
      {
        storage: on.store(),
        clock: { wallMs: on.scratch.clock.now },
        inTurn: on.inTurn,
      },
      { repo: REPO, workId: PULL_WORK, takenOver: true, stage: "followup" },
      async () => ({ ok: true }),
    );
  };
  expect(await offer({ takenOverPulls: true, questions: true })).toBe(
    "hosts-outdated",
  );
  expect(await offer(CARRIES)).toBe(true);
}, 60_000);

test("Work says that the machines need an update when none reads the answer, until one does", async () => {
  await using on = await mergedPull();
  await on.ask((await on.claimed()).lease);
  await on.answer("A");
  const [owner = "", name = ""] = REPO.split("/");
  const repository = {
    repositoryId: String(REPO_ID),
    ownerId: "9",
    owner,
    name,
  };
  const sweep = async (carries: object, full = false) => {
    await on.poll(carries);
    const store = on.store();
    const hostLoads: typeof store.hostLoads = (hosts) =>
      new Map(
        [...store.hostLoads(hosts)].map(([hostId, load]) => [
          hostId,
          full
            ? {
                ...load,
                capacity: {
                  availableSlots: 0,
                  activeAttempts: 0,
                  usableSlots: 0,
                },
              }
            : load,
        ]),
      );
    const swept = Promise.withResolvers<void>();
    await using _offers = startFollowups({
      storage: { ...store, hostLoads },
      clock: {
        wallMs: on.scratch.clock.now,
        sleep: async (_ms: number, signal?: AbortSignal) => {
          swept.resolve();
          if (signal && !signal.aborted) await once(signal, "abort");
          return "aborted" as const;
        },
      },
      random: randomBytes,
      inTurn: on.inTurn,
      onDefect: () => swept.reject(new Error("the sweep failed")),
      source: {
        forgeId: FORGE,
        repositories: [repository],
        scope: { check: async () => ({ kind: "served" }) },
        reader: { base: async () => ({ ok: true, value: {} }) },
      } as unknown as PullOfferOptions["source"],
    });
    await swept.promise;
    return (await on.row()).reason;
  };
  const outdated = "needs an update";
  expect(await sweep({ takenOverPulls: true, questions: true })).toContain(
    outdated,
  );
  // An updated machine that only has no room now needs no update.
  expect(await sweep(CARRIES, true)).not.toContain(outdated);
  expect(await on.poll()).toEqual([]);
  expect(await sweep(CARRIES)).not.toContain(outdated);
  expect(await on.poll()).toMatchObject([{ answers: [{ option: "A" }] }]);
}, 60_000);

test("a host that is not verified cannot put a follow-up's question", async () => {
  await using on = await mergedPull();
  const { lease } = await on.claimed();
  on.verified.length = 0;
  await on.ask(lease);
  expect(await on.waiting()).toBeUndefined();
  expect((await on.offered()).mayAsk).toBeUndefined();
}, 60_000);

test("the question of a pull request that the Hub itself opened reaches the Inbox too", async () => {
  await using on = await pullOnHub();
  await on.read({}, merged);
  const { hostId, incarnation, grantRevision } = on.enrollment;
  const store = on.hub.hub;
  const offerId = "offer-own";
  expect(
    await store.offerFollowup({
      workId: ROUND,
      hostId,
      boot: incarnation,
      grantRevision,
      offerId,
      lifetimeMs: 60_000,
    }),
  ).toMatchObject({ ok: true });
  const lease = await on.claim(undefined, offerId);
  assert(typeof lease !== "string", String(lease));
  const { grantRevision: _, ...held } = lease;
  const candidates = () =>
    store.inboxCandidateWorkIds([String(REPO_ID)], on.scratch.clock.now(), []);
  expect(candidates()).not.toContain(ROUND);
  await store.recordWorkResult({
    id: "result-own",
    hostId,
    authorityGeneration: 1,
    nowMs: on.scratch.clock.now(),
    verifiedHosts: [hostId],
    result: {
      ...held,
      idempotencyKey: "result-own",
      resultKind: "terminal",
      outcome: "asked",
      question: choices(),
      completedAtMs: on.scratch.clock.now(),
    },
  });
  expect(candidates()).toContain(ROUND);
}, 60_000);

test("a repair round still may not ask", async () => {
  await using on = await openTakeover({ agentQuestions: () => true });
  await on.takeOver();
  await on.read({ check: "FAILURE" });
  expect(on.rounds()).toEqual([PULL_WORK]);
  expect(await on.offer("offerRound")).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease !== "string", String(lease));
  const { hostId } = on.host();
  await on.store().recordWorkResult({
    id: "result-round",
    hostId,
    authorityGeneration: 1,
    nowMs: on.scratch.clock.now(),
    verifiedHosts: [hostId],
    result: {
      ...lease,
      idempotencyKey: "result-round",
      resultKind: "terminal",
      outcome: "asked",
      question: choices(),
      completedAtMs: on.scratch.clock.now(),
    },
  });
  expect(on.store().workItem(PULL_WORK, ["1001"])?.attempt?.terminal).toBe(
    "failed",
  );
}, 60_000);
