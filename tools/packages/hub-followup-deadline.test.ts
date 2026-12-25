// Scope: whether the Hub starts another follow-up after one that ended without
// an answer: again while nothing was written, and not while nobody knows what
// became of its launch or of a tracker write.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  LAPSE_GRACE_MS,
  LAPSED,
} from "../../packages/hub/src/storage/lapse.ts";
import { releaseSettledEffect } from "../../packages/hub/src/storage/settlement.ts";
import {
  ISSUE_WORK,
  merged,
  openTakeover,
  PULL_WORK,
  REPO,
} from "./hub-takeover-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { storeWork } from "./hub-work-fixture.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SLOW = 30_000;

/** What a host reports of an agent that answered, before it writes. */
const PROPOSED = { resultKind: "proposal", outcome: "proposed" };
/** And of one that its deadline ended. */
const LATE = {
  resultKind: "terminal",
  outcome: "failed",
  summary: "deadline-passed: the order's deadline passed",
};

type Kind = "launch" | "tracker.write";
type Known = Parameters<typeof releaseSettledEffect>[2];

async function openFollowup() {
  const on = await openTakeover();
  await on.takeOver();
  await on.read({ more: merged });
  const next = async () => {
    expect(on.followups()).toEqual([PULL_WORK]);
    expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
    const lease = await on.claim();
    assert(typeof lease === "object", String(lease));
    return lease;
  };
  type Lease = Awaited<ReturnType<typeof next>>;
  return {
    ...on,
    next,
    /** Keep what the Hub knows of a launch or a write of this attempt. */
    effect: ({ attempt }: Lease, kind: Kind, status: string) =>
      storeWork(on.hub, (db) => {
        const nowMs = on.scratch.clock.now();
        const target =
          kind === "launch"
            ? { workflow: "followup.execute" }
            : {
                sourceInstanceId: "github.com",
                itemId: "12",
                action: "comment",
              };
        const id = `${kind}-${attempt}`;
        db.run("DELETE FROM effect WHERE reservation=?", [id]);
        db.run(
          "INSERT INTO effect VALUES ('work',?,?,?,?,?,?,'digest',?,?,'{}',?)",
          [
            id,
            PULL_WORK,
            attempt,
            (kind === "launch" ? "a" : "b").repeat(31) + attempt,
            kind,
            JSON.stringify(target),
            nowMs + MINUTE,
            status,
            nowMs,
          ],
        );
      }),
    /** The Hub learns how it ended, as from a proof of its host. */
    settle: ({ attempt }: Lease, kind: Kind, known: Known) =>
      storeWork(on.hub, (db) =>
        releaseSettledEffect(
          drizzle(db),
          {
            workId: PULL_WORK,
            attempt,
            reservationId: `${kind}-${attempt}`,
          },
          known,
        ),
      ),
    attempt() {
      const found = on.store().workItem(PULL_WORK, [String(REPO_ID)])?.attempt;
      assert(found);
      return found;
    },
    async report(
      lease: Lease,
      result: { readonly resultKind: string; readonly outcome: string },
    ) {
      const nowMs = on.scratch.clock.now();
      const id = `${result.resultKind}-${lease.leaseId}`;
      expect(
        await on.store().recordWorkResult({
          id,
          hostId: on.host().hostId,
          authorityGeneration: 1,
          nowMs,
          verifiedHosts: [on.host().hostId],
          result: {
            ...lease,
            idempotencyKey: id,
            completedAtMs: nowMs,
            ...result,
          },
        } as unknown as Parameters<
          ReturnType<typeof on.store>["recordWorkResult"]
        >[0]),
      ).toMatchObject({ ok: true });
    },
    /** A person asks for another try. Undefined when the Hub takes it. */
    async retry(requestId: string, attempt: number) {
      let refused: { readonly code: string } | undefined;
      await on.store().decideViewerWork(requestId, (rows) => {
        refused = rows.record({
          requestId,
          key: requestId,
          principalId: "owner",
          principalKind: "human",
          workId: PULL_WORK,
          attempt: null,
          action: "retry",
          requestRevision: 1,
          repoId: REPO,
          arguments: { attempt },
          reason: null,
          payloadDigest: `sha256:${"0".repeat(64)}`,
          outcome: { ok: true },
        });
        return { keep: refused === undefined, value: true };
      });
      return refused?.code;
    },
  };
}

test(
  "a follow-up that wrote nothing before its deadline is tried three times, and once more for a person",
  async () => {
    await using on = await openFollowup();
    for (const attempt of [1, 2, 3]) {
      const lease = await on.next();
      expect(lease.attempt).toBe(attempt);
      on.effect(lease, "launch", "settled");
      await on.report(lease, LATE);
    }
    expect(on.followups()).toEqual([]);
    expect(await on.offer("offerFollowup")).toMatchObject({ ok: false });
    expect(await on.retry("retry-1", 3)).toBeUndefined();
    const asked = await on.next();
    expect(asked.attempt).toBe(4);
    // The issue that the merge settles is not offered in its place.
    expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  },
  SLOW,
);

/** How a follow-up ended, an effect of it that may still act, and what ends
 * the doubt. */
const UNCLEAR: readonly (readonly [
  "failed" | "stopped",
  Kind,
  string,
  Known,
])[] = [
  ["failed", "launch", "possibly-started", "settled"],
  ["failed", "launch", "running", "settled"],
  ["failed", "launch", "escalated", "operator-resolved"],
  ["failed", "tracker.write", "possibly-sent", "confirmed-applied"],
  ["failed", "tracker.write", "possibly-sent", "confirmed-absent"],
  ["failed", "tracker.write", "escalated", "operator-resolved"],
  ["stopped", "launch", "running", "settled"],
  ["stopped", "tracker.write", "possibly-sent", "confirmed-absent"],
];

test.each(UNCLEAR)(
  "after a follow-up that %s, no other starts while its %s is %s, and one does once it is %s",
  async (ending, kind, unclear, known) => {
    await using on = await openFollowup();
    const lease = await on.next();
    on.effect(lease, "launch", "settled");
    // The Hub admits a write only after the agent's answer.
    if (kind === "tracker.write") await on.report(lease, PROPOSED);
    on.effect(lease, kind, unclear);
    if (ending === "failed") await on.report(lease, LATE);
    else expect(await on.end(lease, "stopped")).toMatchObject({ ok: true });
    for (const waited of [0, MINUTE, DAY]) {
      on.scratch.advance(waited);
      await on.read({ more: merged });
      expect(on.followups()).toEqual([]);
      expect(await on.offer("offerFollowup")).toMatchObject({ ok: false });
      expect(await on.claim()).toBe("not offered");
      expect(await on.retry(`retry-${waited}`, 1)).toBe(
        "publication-unsettled",
      );
    }
    on.settle(lease, kind, known);
    expect(await on.next()).toMatchObject({ attempt: 2 });
  },
  SLOW,
);

test(
  "a follow-up whose host never comes back is tried again after its lease, though its launch stays unclear",
  async () => {
    await using on = await openFollowup();
    const lease = await on.next();
    on.effect(lease, "launch", "running");
    const { leaseExpiresAtMs } = on.attempt();
    on.scratch.advance(
      leaseExpiresAtMs + LAPSE_GRACE_MS - 1 - on.scratch.clock.now(),
    );
    expect(await on.store().lapseAttempts()).toMatchObject({ value: [] });
    expect(on.followups()).toEqual([]);
    on.scratch.advance(1);
    // What that launch started can reach no tracker, and its attempt is closed.
    expect(await on.store().lapseAttempts()).toMatchObject({
      value: [{ workId: PULL_WORK, attempt: 1, targetsFreed: true }],
    });
    expect(on.attempt().terminal).toBe(LAPSED);
    await on.read({ more: merged });
    expect(await on.next()).toMatchObject({ attempt: 2 });
  },
  SLOW,
);

test(
  "a host that never comes back after an unclear write keeps every other follow-up from starting, also after a stop",
  async () => {
    await using on = await openFollowup();
    const lease = await on.next();
    on.effect(lease, "launch", "settled");
    await on.report(lease, PROPOSED);
    on.effect(lease, "tracker.write", "possibly-sent");
    const nothingStarts = async () => {
      await on.read({ more: merged });
      expect(on.followups()).toEqual([]);
      expect(await on.offer("offerFollowup")).toMatchObject({ ok: false });
    };
    on.scratch.advance(DAY);
    expect(await on.store().lapseAttempts()).toMatchObject({ value: [] });
    expect(on.attempt().terminal).toBeNull();
    await nothingStarts();
    expect(
      await on.store().recordWorkControl({
        requestId: "stop-1",
        revision: 1,
        target: PULL_WORK,
        action: "stop",
        actor: "operator",
      }),
    ).toMatchObject({ ok: true });
    expect(await on.store().lapseAttempts()).toMatchObject({
      value: [{ workId: PULL_WORK, attempt: 1, targetsFreed: false }],
    });
    expect(on.attempt().terminal).toBe("released:stopped");
    await nothingStarts();
  },
  SLOW,
);
