// Scope: a write of a repair round or a follow-up whose reservation the Hub
// stored and then answered too late. A whole Hub, the host's own ledger and the
// publisher's own waits take part. Only the clock is moved.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { PublishEffect } from "../../packages/dispatcher/src/publisher/effects.ts";
import {
  carryOut,
  createPauses,
  type Work,
} from "../../packages/dispatcher/src/publisher/work.ts";
import {
  type LedgerParts,
  openLedger,
  recordProposal,
} from "./hub-effects-fixture.ts";
import type { openHost } from "./hub-enrollment-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { list } from "./hub-read-fixture.ts";
import { digest, pullOnHub, REPO } from "./hub-rounds-fixture.ts";
import { merged, openTakeover, show } from "./hub-takeover-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";
import { storeWork } from "./hub-work-fixture.ts";

/** Longer than the Hub gives itself for one request about an effect. */
const LATE_MS = 6_000;
/** Longer than a reservation lasts that nobody consumes. */
const LAPSED_MS = 61_000;

const reply = (threadId: string) =>
  ({
    effectKind: "forge.write",
    target: {
      action: "reply-thread",
      repo: REPO,
      prNumber: 7,
      threadId,
      threadRevision: 1,
      bodyDigest: digest,
      bindingAuthorityGeneration: 1,
    },
  }) as const satisfies PublishEffect;
const tracker = (action: "comment" | "state-transition") =>
  ({
    effectKind: "tracker.write",
    target: {
      sourceInstanceId: FORGE,
      itemId: "12",
      bodyDigest: digest,
      bindingAuthorityGeneration: 1,
      ...(action === "comment"
        ? { action }
        : { action, targetState: "closed" }),
    },
  }) as const satisfies PublishEffect;

const grantOf = ({ state }: ReturnType<typeof openHost>) => ({
  grantRevision: state.current().grantRevision,
});

async function claimedRound() {
  const on = await pullOnHub();
  on.ledger[Symbol.dispose]();
  await on.read({ "thread-1": 1, "thread-2": 1 });
  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  recordProposal(on.hub, lease);
  return {
    on,
    lease,
    open: on.open,
    /** The lease as the host's next process renews it. */
    async restarted() {
      await on.host.restart();
      return { ...lease, ...grantOf(on.host) };
    },
    effect: reply("thread-1"),
    another: reply("thread-2"),
    applied: {
      kind: "forge-write-applied",
      forgeRecordId: "PRRC_1",
      observedAtMs: 1,
    },
  } as const;
}

async function claimedFollowup() {
  const on = await openTakeover();
  show(on.reads, {
    more: {
      closingIssuesReferences: list([
        { number: 12, repository: { databaseId: REPO_ID } },
      ]),
    },
  });
  expect(await on.takeOver()).toMatchObject({
    issue: `issue:${FORGE}:${REPO_ID}:12`,
  });
  await on.read({ more: merged });
  expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
  const claim = await on.claim();
  assert(typeof claim === "object", String(claim));
  const lease = { ...claim, grantRevision: on.host().grantRevision };
  recordProposal(on.hub, lease);
  return {
    on,
    lease,
    open: (parts?: LedgerParts) =>
      openLedger(
        join(on.scratch.directory, "host"),
        INSTANCE_ID,
        on.scratch.clock.now,
        parts,
      ),
    async restarted() {
      await on.hostState.restart();
      return { ...lease, ...grantOf(on.hostState) };
    },
    effect: tracker("state-transition"),
    another: tracker("comment"),
    applied: {
      kind: "tracker-write-applied",
      trackerRevision: 2,
      observedAtMs: 1,
    },
  } as const;
}

const KINDS = [
  ["round", claimedRound],
  ["follow-up", claimedFollowup],
] as const;

type Claimed = Awaited<ReturnType<(typeof KINDS)[number][1]>>;

/** The Hub, whose next answers of one kind come too late, or on time where
 * `late` says so. */
function slowed(
  { on }: Claimed,
  late: readonly boolean[],
  what: "reserveEffect" | "effectStatus" = "reserveEffect",
) {
  const store = on.hub.hub as unknown as Record<
    string,
    (...asked: unknown[]) => unknown
  >;
  const answers = store[what];
  assert(answers);
  const left = [...late];
  const answered = <Answer>(answer: Answer) => {
    if (left.shift()) on.scratch.advance(LATE_MS);
    return answer;
  };
  store[what] = (...asked) => {
    const answer = answers.apply(store, asked);
    return answer instanceof Promise ? answer.then(answered) : answered(answer);
  };
}

/** The Hub, which refuses the reservation it is asked for after the late one,
 * before it looks whether it has stored it. */
function refusing({ on }: Claimed, code: string) {
  const store = on.hub.hub as unknown as {
    reserveEffect: (...asked: unknown[]) => unknown;
  };
  const answers = store.reserveEffect;
  let asked = 0;
  store.reserveEffect = (...parts) => {
    asked += 1;
    return asked === 2
      ? { ok: false, code, status: 409 }
      : answers.apply(store, parts);
  };
}

/** Every reservation of the attempt for this kind of effect, as the Hub has it. */
const reserved = ({ on, lease, effect }: Claimed) => {
  let found: unknown[] = [];
  storeWork(on.hub, (db) => {
    found = db
      .query<{ status: string }, [string, number, string]>(
        "SELECT status FROM effect WHERE work_id=? AND attempt_no=? AND effect_kind=? ORDER BY rowid",
      )
      .all(lease.workId, lease.attempt, effect.effectKind)
      .map(({ status }) => status);
  });
  return found;
};

/** Carry one write out as the publisher does. */
function carried(
  { lease, effect, applied }: Claimed,
  ledger: ReturnType<Claimed["open"]>,
  sent: string[],
  {
    asked = effect as PublishEffect,
    held = lease,
    onWait = (): void => undefined,
  } = {},
) {
  const request = {
    claim: lease,
    signal: new AbortController().signal,
    obstacle: () => undefined,
    recheck: () => undefined,
    lease: () => held,
  } as unknown as Work["request"];
  const publication = {
    wait: () => undefined,
    goOn: () => undefined,
  } as unknown as Work["publication"];
  return carryOut(
    {
      request,
      effects: ledger,
      publication,
      token: { lasts: () => undefined },
      pause: createPauses(request, publication, {
        now: () => 1,
        sleep: async () => onWait(),
      }),
    },
    asked,
    "The write",
    async () => undefined,
    async () => {
      sent.push(JSON.stringify(asked.target));
      return { applied };
    },
  );
}

for (const [kind, open] of KINDS) {
  test(`a ${kind} goes on with the reservation that the Hub answered too late`, async () => {
    const claimed = await open();
    await using _on = claimed.on;
    // More often than a write may fail.
    slowed(claimed, [true, true, true, true]);
    using ledger = claimed.open();
    const sent: string[] = [];
    expect(await carried(claimed, ledger, sent)).toEqual(claimed.applied);
    expect(sent).toHaveLength(1);
    expect(reserved(claimed)).toEqual(["confirmed-applied"]);
    const { workId, attempt } = claimed.lease;
    expect(ledger.history(workId, attempt).at(-1)).toMatchObject({
      step: "applied",
      reported: true,
    });
  });

  test.each([
    ["busy", ["confirmed-applied"]],
    ["quarantine-active", ["confirmed-applied"]],
    ["grant-stale", ["abandoned", "confirmed-applied"]],
  ])(
    `a ${kind} keeps the late reservation in mind when the Hub refuses the next request as %s`,
    async (code, reservations) => {
      const claimed = await open();
      await using _on = claimed.on;
      slowed(claimed, [true]);
      refusing(claimed, code);
      using ledger = claimed.open();
      const sent: string[] = [];
      expect(await carried(claimed, ledger, sent)).toEqual(claimed.applied);
      expect(sent).toHaveLength(1);
      expect(reserved(claimed)).toEqual(reservations);
    },
  );

  test(`a ${kind} ends for a person, with its late reservation given back, when the Hub then forbids it`, async () => {
    const claimed = await open();
    await using _on = claimed.on;
    slowed(claimed, [true]);
    refusing(claimed, "effect-forbidden");
    using ledger = claimed.open();
    const sent: string[] = [];
    await expect(carried(claimed, ledger, sent)).rejects.toThrow(
      "effect-forbidden",
    );
    expect(sent).toEqual([]);
    expect(reserved(claimed)).toEqual(["abandoned"]);
  });

  test(`a ${kind} whose reservation lapsed before it was asked for again reserves anew`, async () => {
    const claimed = await open();
    await using _on = claimed.on;
    slowed(claimed, [true]);
    using ledger = claimed.open();
    const sent: string[] = [];
    let waits = 0;
    const onWait = () => {
      waits += 1;
      if (waits === 1) claimed.on.scratch.advance(LAPSED_MS);
    };
    expect(await carried(claimed, ledger, sent, { onWait })).toEqual(
      claimed.applied,
    );
    expect(waits).toBe(1);
    expect(sent).toHaveLength(1);
    expect(reserved(claimed)).toEqual(["abandoned", "confirmed-applied"]);
  });

  test(`a ${kind} outlasts a Hub that is late with what it knows of the reservation`, async () => {
    const claimed = await open();
    await using _on = claimed.on;
    // The look after each late answer is on time, so each try ends.
    const each = [true, false];
    slowed(claimed, [each, each, each, each].flat(), "effectStatus");
    using ledger = claimed.open();
    const sent: string[] = [];
    expect(await carried(claimed, ledger, sent)).toEqual(claimed.applied);
    expect(sent).toHaveLength(1);
  });

  test(`a ${kind} whose dispatcher restarts after the late answer writes once`, async () => {
    const claimed = await open();
    await using _on = claimed.on;
    slowed(claimed, [true]);
    const { lease, effect } = claimed;
    {
      using ledger = claimed.open();
      expect(
        await ledger.perform(lease, effect, () => assert.fail()),
      ).toMatchObject({ state: "not-started", code: "deadline-passed" });
    }
    const held = await claimed.restarted();
    using ledger = claimed.open();
    const sent: string[] = [];
    expect(await carried(claimed, ledger, sent, { held })).toEqual(
      claimed.applied,
    );
    expect(sent).toHaveLength(1);
    expect(reserved(claimed)).toEqual(["abandoned", "confirmed-applied"]);
  });

  test(`a ${kind} takes no reservation of another write, and sends nothing for it`, async () => {
    const claimed = await open();
    await using _on = claimed.on;
    slowed(claimed, [true]);
    const { lease, effect, another } = claimed;
    using ledger = claimed.open();
    expect(
      await ledger.perform(lease, effect, () => assert.fail()),
    ).toMatchObject({ code: "deadline-passed", reported: false });
    const sent: string[] = [];
    await expect(
      carried(claimed, ledger, sent, { asked: another }),
    ).rejects.toThrow("exclusivity-held");
    expect(
      await ledger.perform(
        { ...lease, attempt: lease.attempt + 1 },
        effect,
        () => assert.fail(),
      ),
    ).toMatchObject({ state: "not-started", code: "lease-lost" });
    expect(sent).toEqual([]);
    expect(reserved(claimed)).toEqual(["reserved"]);
  });

  test(`a ${kind} that has changed since the late answer gives that reservation back`, async () => {
    const claimed = await open();
    await using _on = claimed.on;
    slowed(claimed, [true]);
    const { lease, effect } = claimed;
    using ledger = claimed.open();
    await ledger.perform(lease, effect, () => assert.fail());
    const { target } = effect;
    const asked = {
      ...effect,
      target: { ...target, bodyDigest: `sha256:${"7".repeat(64)}` },
    } as PublishEffect;
    const sent: string[] = [];
    expect(await carried(claimed, ledger, sent, { asked })).toEqual(
      claimed.applied,
    );
    expect(sent).toEqual([JSON.stringify(asked.target)]);
    expect(reserved(claimed)).toEqual(["abandoned", "confirmed-applied"]);
  });

  test(`a ${kind} that may have written after a late reservation does not write again`, async () => {
    const claimed = await open();
    await using _on = claimed.on;
    slowed(claimed, [true]);
    const { lease, effect } = claimed;
    let sent = 0;
    const lost = async () => {
      sent += 1;
      throw new Error("no answer");
    };
    {
      using ledger = claimed.open();
      await ledger.perform(lease, effect, lost);
      for (const _ of [1, 2])
        expect(await ledger.perform(lease, effect, lost)).toMatchObject({
          state: "uncertain",
        });
    }
    const held = await claimed.restarted();
    using ledger = claimed.open();
    await ledger.recover();
    expect(await ledger.perform(held, effect, lost)).toMatchObject({
      state: "uncertain",
    });
    expect(sent).toBe(1);
  });
}
