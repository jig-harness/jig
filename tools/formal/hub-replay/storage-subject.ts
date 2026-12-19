// The real SQLite storage as a replay layer. Each operation of the model is
// answered by storage, driven by the harness (host, network and clock
// actions, with the storage state read back), or owed by the issue that will
// build it. The storage module is a constructor argument so a mutated build
// can be replayed with the same cases.

import { recoveryFixture } from "../../design/hub-storage-recovery-fixture.ts";
import type {
  HubEvent,
  Operation,
  StateSummary,
} from "../hub-admission-types.ts";
import { type AliasTable, refusal, unknownReservation } from "./aliases.ts";
import type { ReplayCase, ReplayStep } from "./cases.ts";
import type { DecisionFacet, Observed } from "./compare.ts";
import type {
  Boundary,
  OperationTable,
  Owed,
  ReplaySubject,
  Session,
  StepContext,
} from "./subject.ts";
import {
  type Result,
  StorageWorld,
  type StorageModule,
} from "./storage-world.ts";

const OWED_RESERVATION = 3560;
const OWED_LEASES = 3559;
const OWED_SESSIONS = 3532;
const OWED_RESTORE = 3534;

const owed = (issue: number, reason: string) =>
  ({ mode: "owed", issue, reason }) as const;

/** How storage handles each operation of the model. */
export const STORAGE_OPERATIONS = {
  "grant.revoke": { mode: "answered" },
  "grant.issue": { mode: "answered" },
  "host.hello": owed(
    OWED_SESSIONS,
    "host sessions and incarnations have no storage operation",
  ),
  "restore.fence": owed(
    OWED_RESTORE,
    "the restore fence has no storage operation",
  ),
  "restore.open": owed(
    OWED_RESTORE,
    "opening after a restore has no storage operation",
  ),
  "work.claim": { mode: "answered" },
  "lease.renew": owed(OWED_LEASES, "lease renewal has no storage operation"),
  "lease.release": owed(OWED_LEASES, "lease release has no storage operation"),
  "lease.expire": { mode: "driven" },
  "effect.reserve": { mode: "answered" },
  "effect.consume": { mode: "answered" },
  "effect.admitted": { mode: "answered" },
  "network.lose-reply": { mode: "driven" },
  "hub.crash": { mode: "driven" },
  "hub.recover": { mode: "driven" },
  "host.record-handoff": { mode: "driven" },
  "host.burn-unused": { mode: "driven" },
  "host.crash": { mode: "driven" },
  "host.launch": { mode: "driven" },
  "host.runtime-fence": owed(
    OWED_RESERVATION,
    "runtime-fence evidence has no storage operation",
  ),
  "hub.verify-sender-exclusion": owed(
    OWED_RESERVATION,
    "external-write exclusion checks have no storage operation",
  ),
  "hub.verify-destination-exclusion": owed(
    OWED_RESERVATION,
    "external-write exclusion checks have no storage operation",
  ),
  "hub.confirm-authoritative-absent": owed(
    OWED_RESERVATION,
    "authoritative reads have no storage operation",
  ),
  "hub.confirm-authoritative-applied": owed(
    OWED_RESERVATION,
    "authoritative reads have no storage operation",
  ),
  "effect.reconcile": { mode: "answered" },
  "effect.escalate": { mode: "answered" },
  "effect.abandon": owed(
    OWED_RESERVATION,
    "abandoning a reservation has no storage operation",
  ),
  "admin.effect.resolve": owed(
    OWED_RESERVATION,
    "administrator resolution has no storage operation",
  ),
} as const satisfies OperationTable;

/** Storage refusal codes read as the model's, one table per operation. */
export const STORAGE_ALIASES: AliasTable = {
  "work.claim": [
    {
      from: "exclusive-target-conflict",
      to: "exclusivity-held",
      reason:
        "the target is held by an earlier attempt, as the model's exclusivity",
    },
  ],
  "effect.reserve": [
    {
      from: "exclusive-target-conflict",
      to: "exclusivity-held",
      reason:
        "the target is already held by a reservation, as the model's exclusivity",
    },
    {
      from: "grant-stale",
      to: "lease-lost",
      when: (previous) => previous.lease === null,
      reason:
        "the model ends a lease when its grant is revoked; storage keeps the attempt and fences it by grant revision",
    },
  ],
  "effect.consume": [
    {
      from: "reservation-expired",
      to: "lease-lost",
      reason:
        "a reservation never outlives its lease, so a lapse past it is the lease ending",
    },
    {
      from: "grant-stale",
      to: "invalid-request",
      when: unknownReservation,
      reason:
        "storage checks the grant before it looks a reservation up; the model checks that the reservation exists first",
    },
    {
      from: "lease-lost",
      to: "invalid-request",
      when: unknownReservation,
      reason:
        "storage binds a reservation to its host and attempt, so one it cannot bind reads as a lost lease",
    },
  ],
  "effect.admitted": [
    {
      from: "duplicate-operation",
      to: "no-reply-right",
      reason:
        "a receipt is signed once; a spent or lost one has no right to a reply",
    },
  ],
};

const EVIDENCE_SETTLED: Record<string, { state: string; evidence: string }> = {
  "local-burn-attestation": {
    state: "confirmed-absent",
    evidence: "local-burn-attestation",
  },
};
const STORAGE_EVIDENCE = new Set([
  "local-burn-attestation",
  "bare-absence-read",
]);

/** Whether the model's state before a step leaves a receipt that storage
    would refuse to sign: the grant it was issued under or its lease ended. */
function withheldReceipt(step: ReplayStep, previous: StateSummary) {
  if (
    step.event.op !== "effect.admitted" ||
    step.decision.kind !== "receipt-issued"
  )
    return undefined;
  const res = previous.reservations[step.event.reservation ?? -1];
  if (!res) return undefined;
  const host = previous.hosts.find((h) => h.host === res.host);
  const grantEnded = host?.enabledRevision !== res.grantRevision;
  const leaseEnded = previous.lease === null || previous.lease.id !== res.lease;
  if (!grantEnded && !leaseEnded) return undefined;
  const code = grantEnded ? "grant-stale" : "invalid-input";
  return {
    name: "receipt withheld",
    expected: { kind: "withheld", code },
  } satisfies Boundary;
}

function owedByContext(
  step: ReplayStep,
  previous: StateSummary,
): Owed | undefined {
  const { event, decision } = step;
  if (
    event.op === "work.claim" &&
    decision.kind === "claimed" &&
    previous.reservations.length > 0
  )
    return {
      issue: OWED_LEASES,
      reason:
        "the model grants a claim after an earlier attempt ended; storage has no operation that ends an attempt",
    };
  if (
    event.op === "effect.reconcile" &&
    !STORAGE_EVIDENCE.has(event.evidence ?? "")
  )
    return {
      issue: OWED_RESERVATION,
      reason: `${event.evidence} evidence has no storage operation`,
    };
  return undefined;
}

type Handler = (
  world: StorageWorld,
  ctx: StepContext,
) => Promise<DecisionFacet>;
const need = (value: number | undefined): number => {
  if (value === undefined) throw new Error("A recorded event lacks a field");
  return value;
};
const answer = (result: Result, accepted: string, ctx: StepContext) =>
  result.ok ? { kind: accepted } : refusal(STORAGE_ALIASES, result.code, ctx);

const HANDLERS: Partial<Record<Operation, Handler>> = {
  "grant.issue": async (w, ctx) =>
    answer(await w.issueGrant(need(ctx.step.event.host)), "ack", ctx),
  "grant.revoke": async (w, ctx) =>
    answer(await w.revokeGrant(need(ctx.step.event.host)), "ack", ctx),
  "work.claim": async (w, ctx) => {
    const { event } = ctx.step;
    return answer(
      await w.claim(
        ctx.index,
        need(event.host),
        need(event.attempt),
        need(event.grantRevision),
      ),
      "claimed",
      ctx,
    );
  },
  "effect.reserve": async (w, ctx) => {
    const {
      index,
      previous,
      step: { event },
    } = ctx;
    const next = previous.reservations.length;
    const result = await w.reserve(
      index,
      next,
      need(event.host),
      need(event.attempt),
      need(event.grantRevision),
      event.effectKind ?? "launch",
    );
    return result.ok
      ? { kind: "reserved", reservation: next }
      : refusal(STORAGE_ALIASES, result.code, ctx);
  },
  "effect.consume": async (w, ctx) => {
    const {
      index,
      step: { event },
    } = ctx;
    const result = await w.consume(
      index,
      need(event.reservation),
      need(event.invocation),
    );
    return result.ok
      ? { kind: "admitted", invocation: need(event.invocation) }
      : refusal(STORAGE_ALIASES, result.code, ctx);
  },
  "effect.admitted": async (w, ctx) => {
    const {
      boundary,
      step: { event },
    } = ctx;
    const signed = await w.signReceipt(need(event.reservation));
    if (boundary)
      return signed?.ok
        ? { kind: "receipt-issued" }
        : { kind: "withheld", code: String(signed?.code ?? "no-receipt") };
    if (signed === undefined)
      return { kind: "refused", code: "no-reply-right" };
    return signed.ok
      ? { kind: "receipt-issued" }
      : refusal(STORAGE_ALIASES, String(signed.code), ctx);
  },
  "effect.reconcile": async (w, ctx) => {
    const {
      index,
      step: { event },
    } = ctx;
    const evidence = event.evidence ?? "";
    const result = await w.reconcile(
      index,
      need(event.reservation),
      need(event.invocation),
      need(event.attempt),
      evidence,
    );
    const settled = EVIDENCE_SETTLED[evidence];
    if (result.ok && settled) return { kind: "settled", ...settled };
    return result.ok
      ? { kind: "unexpected-settlement" }
      : refusal(STORAGE_ALIASES, result.code, ctx);
  },
  "effect.escalate": async (w, ctx) => {
    const {
      index,
      step: { event },
    } = ctx;
    return answer(
      await w.escalate(index, need(event.reservation), need(event.invocation)),
      "escalated",
      ctx,
    );
  },
  "network.lose-reply": async (w, { step: { event } }) => {
    w.peer.loseReply(need(event.reservation));
    return { kind: "ack" };
  },
  "hub.crash": async (w) => {
    w.crash();
    return { kind: "ack" };
  },
  "hub.recover": async (w) => {
    await w.recover();
    return { kind: "ack" };
  },
  "host.crash": async (w, { step: { event } }) => {
    w.peer.hostCrash(need(event.host));
    return { kind: "ack" };
  },
  "host.record-handoff": async (w, { step: { event } }) =>
    w.peer.recordHandoff(need(event.reservation))
      ? { kind: "handoff-started" }
      : { kind: "refused", code: "receipt-unusable" },
  "host.burn-unused": async (w, { step: { event } }) =>
    w.peer.burn(need(event.reservation), need(event.invocation))
      ? { kind: "burned-unused" }
      : { kind: "refused", code: "handoff-already-decided" },
  "host.launch": async (w, { step: { event } }) => {
    const outcome = w.peer.launch(need(event.reservation));
    return outcome === "launched"
      ? { kind: "launched" }
      : { kind: "refused", code: outcome };
  },
  "lease.expire": async (w) => {
    const ends = w.reader.liveLeaseExpiry();
    if (ends !== undefined) w.nowMs = ends + 1;
    return {
      kind: "released",
      exclusivityStillHeld: w.reader.heldByOpenEffect(),
    };
  },
};

function hostsOf(state: StateSummary, event: HubEvent): number[] {
  const hosts = new Set(state.hosts.map((h) => h.host));
  if (event.host !== undefined) hosts.add(event.host);
  return [...hosts].sort((a, b) => a - b);
}

class StorageSession implements Session {
  private readonly world: StorageWorld;
  private readonly cleanup: () => void;

  constructor(world: StorageWorld, cleanup: () => void) {
    this.world = world;
    this.cleanup = cleanup;
  }

  async act(ctx: StepContext): Promise<Observed> {
    const { world } = this;
    const handler = HANDLERS[ctx.step.event.op];
    if (!handler)
      throw new Error(`No storage handler for ${ctx.step.event.op}`);
    const before = { ...world.peer.counts };
    world.beginStep();
    const decision = await handler(world, ctx);
    if (ctx.boundary) return { decision };
    return {
      decision,
      state: world.reader.readState(hostsOf(ctx.step.state, ctx.step.event)),
      durable: world.reader.readDurable(),
      effects: world.effectsSince(before),
    };
  }

  close() {
    this.world.close();
    this.cleanup();
  }
}

export function storageSubject(
  module: StorageModule,
  name = "storage",
): ReplaySubject {
  return {
    name,
    operations: STORAGE_OPERATIONS,
    owedByContext,
    boundaryAt: withheldReceipt,
    async open(replayCase: ReplayCase): Promise<Session> {
      const fixture = recoveryFixture();
      const world = new StorageWorld(module, fixture);
      try {
        await world.start(replayCase.initial);
      } catch (error) {
        fixture[Symbol.dispose]();
        throw error;
      }
      return new StorageSession(world, () => fixture[Symbol.dispose]());
    },
  };
}
