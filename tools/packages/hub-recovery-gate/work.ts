// Scope: what the enrolled host does with work in the recovery scenarios, each
// as a signed request of its own.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import type {
  AttemptLease,
  Effect,
} from "../../../packages/dispatcher/src/effects/ledger.ts";
import { EnrollmentFailure } from "../../../packages/protocol/src/enrollment-failure.ts";
import {
  type HostBatchReply,
  isHostBatchReply,
} from "../../../packages/protocol/src/contract/entry.ts";
import { effectDigest } from "../../../packages/protocol/src/effect-journal.ts";
import { destination, openLedger, push } from "../hub-effects-fixture.ts";
import { HubFixtureError } from "../hub-server-data.ts";
import { type Installation, REPO } from "./installation.ts";
import { INSTANCE } from "./recovery-store.ts";

type Batch = HostBatchReply["payload"];
type Event = Batch["events"][number];
export type Offer = Extract<Event, { kind: "work.offered" }>["payload"];

/** What the host's feed holds after a cursor. */
export async function offered(
  { host }: Installation,
  cursor: string | null,
): Promise<Batch> {
  const { status: _status, ...reply } = await host.ask(
    "/v1/feed",
    "host.feed",
    { cursor, waitMs: 0 },
  );
  assert(isHostBatchReply(reply), JSON.stringify(reply));
  return reply.payload;
}

export function offerIn(event: Event | undefined): Offer {
  assert(event?.kind === "work.offered");
  return event.payload;
}

/** Ask for the work of one offer, under a key of its own. */
export function claimOf(
  { host }: Installation,
  event: Event | undefined,
  to: Parameters<Installation["host"]["ask"]>[3] = {},
) {
  const offer = offerIn(event);
  return host.ask(
    "/v1/work/claim",
    "work.claim",
    {
      idempotencyKey: crypto.randomUUID(),
      offerId: offer.offerId,
      workId: offer.workId,
      expectedEvidenceRevision: offer.evidenceRevision,
      evaluationGeneration: offer.evaluationGeneration,
      grantRevision: offer.grantRevision,
    },
    to,
  );
}

const PATCH = push.target.patchDigest;

/** Report how an attempt goes on, or how it ended. */
export async function report(
  hub: Installation,
  lease: AttemptLease,
  result:
    | { resultKind: "proposal"; outcome: "proposed"; patchDigest: string }
    | { resultKind: "terminal"; outcome: "failed" },
) {
  const { workId, attempt, leaseId, evidenceRevision } = lease;
  const reply = await hub.host.ask("/v1/work/result", "work.result", {
    idempotencyKey: crypto.randomUUID(),
    workId,
    attempt,
    leaseId,
    evidenceRevision,
    completedAtMs: hub.clock.now(),
    ...result,
  });
  assert.equal(reply.status, 200, JSON.stringify(reply));
}

export const proposal = {
  resultKind: "proposal",
  outcome: "proposed",
  patchDigest: PATCH,
} as const;

/** Claim the work of one offer, which has to be granted. */
export async function granted(
  hub: Installation,
  event: Event | undefined,
): Promise<AttemptLease> {
  const reply = await claimOf(hub, event);
  assert.equal(reply.status, 200, JSON.stringify(reply));
  return reply.payload as unknown as AttemptLease;
}

/** The push of the first attempt at one issue. */
export const pushOf = ({ attempt }: AttemptLease): Effect => ({
  ...push,
  target: { ...push.target, repo: REPO, branch: `jig/issue-12-${attempt}` },
});

/** Ask to reserve the same push again, under a key of its own. */
export function reserveOf({ host }: Installation, lease: AttemptLease) {
  const { workId, attempt, leaseId, grantRevision } = lease;
  const { effectKind, target } = pushOf(lease);
  const bindingAuthorityGeneration = host.current().authorityGeneration;
  const effect = {
    effectKind,
    target: { ...target, bindingAuthorityGeneration },
    workId,
    attempt,
  };
  return host.ask("/v1/effect/reserve", "effect.reserve", {
    ...effect,
    idempotencyKey: crypto.randomUUID(),
    leaseId,
    grantRevision,
    expectedEvidenceRevision: lease.evidenceRevision,
    effectDigest: effectDigest(effect as Parameters<typeof effectDigest>[0]),
  });
}

/** The host's own ledger of its effects, with the branch that takes a push.
 * While `cut`, the host cannot tell the Hub that it knows no outcome. */
export function effectsOf({ cwd, clock }: Installation, { cut = false } = {}) {
  const directory = join(cwd, "state");
  const branch = destination(directory);
  const ledger = openLedger(directory, INSTANCE, clock.now, {
    wrap: (hub) => ({
      ...hub,
      async escalate(payload) {
        if (cut) throw new EnrollmentFailure("hub-unreachable", "cut off");
        await hub.escalate(payload);
      },
    }),
  });
  return {
    recover: ledger.recover,
    sent: branch.sent,
    /** The request that consumed the push, to be sent once more. */
    consumed(lease: AttemptLease) {
      const { workId, attempt, leaseId, grantRevision } = lease;
      const [effect] = ledger.history(workId, attempt);
      assert(effect?.reservationId && effect.invocationId);
      const { seq, digest } = ledger.journal.tip(effect.incarnation);
      return {
        workId,
        attempt,
        leaseId,
        grantRevision,
        expectedEvidenceRevision: lease.evidenceRevision,
        reservationId: effect.reservationId,
        invocationId: effect.invocationId,
        journalTipSeq: seq,
        journalTipDigest: digest,
        patchDigest: PATCH,
      };
    },
    /** Push, and lose the answer. */
    push: (lease: AttemptLease) =>
      ledger.perform(lease, pushOf(lease), async () => {
        branch.send("push");
        throw new HubFixtureError("the answer of the push is lost");
      }),
    [Symbol.dispose]: () => ledger[Symbol.dispose](),
  };
}
