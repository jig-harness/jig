/**
 * A stand-in subject for the hosted Hub's independent contract cases.
 * Its deterministic decisions follow the catalog's rules so the suite can
 * show it catches each deliberate fault. The test-only route
 * skeleton (tools/design/hub-controllers/) mounts these four handlers and is
 * the subject; the cases and the judge stay.
 *
 * Each fault is one deliberate change to one rule:
 *
 * - `grant`: authorize on any enabled grant, whatever its revision or scope.
 * - `field-type`: write integer counters in replies as decimal strings.
 * - `refusal`: skip the replay guard (a consumed reservation, a reused key).
 * - `transaction`: apply a decision's writes before its last check and keep
 *   them when that check refuses.
 */
import { createHash } from "node:crypto";
import { canonical } from "../../../design/hub-storage/replay-delivery.ts";
import { isRecord } from "../../../lib/record.ts";
import type { Caller, Fault } from "./cases.ts";
import type { Effect, HubState, Observation } from "./judge.ts";

/** One request, as a subject receives it: no expectation travels with it. */
export interface Invocation {
  readonly route: string;
  /** The listener the case names when it carries an operation audience. */
  readonly audience?: string;
  readonly clockMs: number;
  readonly state: HubState;
  readonly caller: Caller;
  readonly body: unknown;
}

export interface ContractSubject {
  readonly name: string;
  invoke(invocation: Invocation): Observation;
}

const LEASE_MS = 300_000;
/** Evidence deadlines by effect kind; other writes default to five minutes. */
const EVIDENCE_MS: Record<string, number> = { "pr.merge": 60_000 };
const WRITE_EVIDENCE_MS = 300_000;

type Row = Record<string, unknown>;

class Refusal {
  readonly status: number;
  readonly code: string;
  readonly reason: string;
  /** Effects a faulty transaction let out before it refused. */
  effects: readonly Effect[] = [];

  constructor(status: number, code: string, reason: string) {
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}

interface Reply {
  readonly status: number;
  readonly reply: unknown;
  readonly effects: readonly Effect[];
}

type Outcome = Reply | Refusal;
type Check = () => Refusal | undefined;

/** The first check that refuses, if any does. */
function first(checks: readonly Check[]): Refusal | undefined {
  for (const check of checks) {
    const refusal = check();
    if (refusal) return refusal;
  }
  return undefined;
}

const refuseIf =
  (refused: boolean, status: number, code: string, reason: string) =>
  (): Refusal | undefined =>
    refused ? new Refusal(status, code, reason) : undefined;

const digest = (value: unknown): string =>
  createHash("sha256").update(canonical(value)).digest("hex");

function row(state: HubState, table: string, key: unknown): Row | undefined {
  const value = state[table]?.[String(key)];
  return isRecord(value) ? value : undefined;
}

function put(state: HubState, table: string, key: unknown, value: Row): void {
  state[table] = { ...(state[table] ?? {}), [String(key)]: value };
}

const num = (value: unknown): number =>
  typeof value === "number" ? value : Number.NaN;

function payloadOf(body: unknown): Row {
  const payload = isRecord(body) ? body.payload : undefined;
  return isRecord(payload) ? payload : {};
}

function envelope(kind: string, body: unknown, payload: Row): Row {
  const id = isRecord(body) ? body.id : undefined;
  return {
    kind,
    v: 1,
    id: `${kind === "error" ? "err" : "rep"}-${String(id ?? "unparsed")}`,
    ...(typeof id === "string" ? { replyTo: id } : {}),
    payload,
  };
}

/** A refusal when a counter the request carries is not an integer. */
const integers =
  (p: Row, fields: readonly string[]): Check =>
  () => {
    const bad = fields.find((f) => !Number.isSafeInteger(p[f]));
    return bad === undefined
      ? undefined
      : new Refusal(400, "invalid-request", `${bad} must be an integer`);
  };

const staleRevision =
  (work: Row, p: Row): Check =>
  () =>
    work.evidenceRevision === p.expectedEvidenceRevision
      ? undefined
      : new Refusal(409, "stale-revision", "the work advanced");

/** A dispatcher's request after its identity, grant and scope checks. */
interface HostRequest {
  readonly p: Row;
  readonly host: Row;
  readonly work: Row;
}

class StandIn implements ContractSubject {
  readonly name: string;
  private readonly faults: ReadonlySet<Fault>;

  constructor(faults: ReadonlySet<Fault>) {
    this.faults = faults;
    this.name =
      faults.size === 0 ? "stand-in" : `stand-in(${[...faults].join(",")})`;
  }

  private count(n: unknown): unknown {
    return this.faults.has("field-type") ? String(n) : n;
  }

  /** Whether the caller's grant admits the request. */
  private grantHolds(enabled: unknown, presented: unknown): boolean {
    if (this.faults.has("grant")) return typeof enabled === "number";
    return typeof enabled === "number" && enabled === presented;
  }

  private inScope(scope: unknown, repo: unknown): boolean {
    if (this.faults.has("grant")) return true;
    return Array.isArray(scope) && scope.includes(repo);
  }

  /** A repeat of a recorded keyed request: refused when it differs, else answered again. */
  private replay(
    prior: Row | undefined,
    p: Row,
    answer: () => Outcome,
  ): Outcome | undefined {
    if (!prior || this.faults.has("refusal")) return undefined;
    if (digest(prior.request) !== digest(p))
      return new Refusal(409, "key-reused", "same key, different request");
    return answer();
  }

  /** Run the last check and the writes as one transaction. */
  private commit(last: Check, write: () => Effect[]): Effect[] | Refusal {
    if (this.faults.has("transaction")) {
      const effects = write();
      const refusal = last();
      if (refusal) refusal.effects = effects;
      return refusal ?? effects;
    }
    return last() ?? write();
  }

  invoke(invocation: Invocation): Observation {
    const state = structuredClone(invocation.state);
    const handler = ROUTES[invocation.route];
    const outcome = handler
      ? handler(this, { ...invocation, state })
      : new Refusal(404, "not-found", `no route ${invocation.route}`);
    if (!(outcome instanceof Refusal)) return { ...outcome, state };
    const { status, code, reason, effects } = outcome;
    const reply = envelope("error", invocation.body, { code, reason });
    return { status, reply, state, effects };
  }

  epochFetch({ state, clockMs, body }: Invocation): Outcome {
    const p = payloadOf(body);
    const hub = row(state, "instance", "hub") ?? {};
    const expected = p.expectedInstanceId;
    if (expected !== undefined && expected !== hub.instanceId)
      return new Refusal(403, "instance-mismatch", "another hub instance");
    const quarantine = hub.quarantineActive === true;
    return {
      status: 200,
      reply: envelope("epoch.current", body, {
        instanceId: hub.instanceId,
        recoveryEpoch: this.count(hub.recoveryEpoch),
        quarantineActive: quarantine,
        ...(quarantine ? { quarantineEndsAtMs: hub.quarantineEndsAtMs } : {}),
        issuedAtMs: clockMs,
        challenge: p.challenge,
      }),
      effects: [],
    };
  }

  /** The identity, grant and scope checks every dispatcher request passes. */
  private hostRequest(
    { state, caller, body }: Invocation,
    counters: readonly string[],
  ): HostRequest | Refusal {
    const p = payloadOf(body);
    const host = row(state, "hosts", caller.hostId) ?? {};
    const work = row(state, "work", p.workId) ?? {};
    return (
      first([
        integers(p, counters),
        refuseIf(
          !row(state, "hosts", caller.hostId),
          401,
          "credential-revoked",
          "unknown host",
        ),
        refuseIf(
          host.incarnation !== caller.incarnation,
          409,
          "incarnation-fenced",
          "a later incarnation is active",
        ),
        refuseIf(
          row(state, "instance", "hub")?.quarantineActive === true,
          503,
          "quarantine-active",
          "a restore still holds new admissions",
        ),
        refuseIf(
          !row(state, "work", p.workId),
          404,
          "unknown-target",
          "unknown work",
        ),
        refuseIf(
          !this.grantHolds(host.grantRevision, p.grantRevision),
          403,
          "grant-stale",
          "grant revision is not the enabled one",
        ),
        refuseIf(
          !this.inScope(host.scope, work.repo),
          403,
          "outside-scope",
          "work outside the host's scope",
        ),
      ]) ?? { p, host, work }
    );
  }

  private granted(
    inv: Invocation,
    req: HostRequest,
    lease: Row,
    replayed: boolean,
  ): Row {
    const { host, work } = req;
    return envelope("work.granted", inv.body, {
      instanceId: row(inv.state, "instance", "hub")?.instanceId,
      hostId: inv.caller.hostId,
      incarnation: inv.caller.incarnation,
      authorityGeneration: this.count(host.authorityGeneration),
      workId: lease.workId,
      attempt: this.count(lease.attempt),
      leaseId: lease.leaseId,
      leaseExpiresAtMs: lease.expiresAtMs,
      evidenceRevision: this.count(work.evidenceRevision),
      evaluationGeneration: this.count(work.evaluationGeneration),
      grantRevision: this.count(host.grantRevision),
      target: work.target,
      serverTimeMs: inv.clockMs,
      ...(replayed ? { replayed: true } : {}),
    });
  }

  private claimReplay(inv: Invocation, req: HostRequest): Outcome | undefined {
    const prior = row(inv.state, "claims", req.p.idempotencyKey);
    return this.replay(prior, req.p, () => {
      const lease = row(inv.state, "leases", prior?.workId);
      const live =
        lease?.attempt === prior?.attempt &&
        num(lease?.expiresAtMs) > inv.clockMs;
      return lease && live
        ? {
            status: 200,
            reply: this.granted(inv, req, lease, true),
            effects: [],
          }
        : new Refusal(409, "lease-expired", "the claimed lease lapsed");
    });
  }

  /** The offer, generation, hold and exclusivity checks of a new claim. */
  private claimChecks(
    { state, caller, clockMs }: Invocation,
    { p, work }: HostRequest,
  ): Refusal | undefined {
    const offer = row(state, "offers", p.offerId);
    const bound =
      offer?.state === "live" &&
      offer.hostId === caller.hostId &&
      offer.incarnation === caller.incarnation &&
      offer.workId === p.workId;
    const live = row(state, "leases", p.workId);
    return first([
      refuseIf(
        !bound,
        409,
        "offer-expired",
        "the offer is not live for this host",
      ),
      refuseIf(
        p.evaluationGeneration !== work.evaluationGeneration,
        409,
        "stale-generation",
        "a newer evaluation exists",
      ),
      refuseIf(work.hold !== null, 409, "work-stopped", "the work is held"),
      refuseIf(
        num(live?.expiresAtMs) > clockMs,
        409,
        "exclusivity-held",
        "another attempt holds the work",
      ),
    ]);
  }

  private grantClaim(inv: Invocation, req: HostRequest): Outcome {
    const { state, caller, clockMs } = inv;
    const { p, work } = req;
    const attempt = num(work.attempts) + 1;
    const lease = {
      workId: p.workId,
      leaseId: digest(["lease", p.workId, attempt]).slice(0, 32),
      hostId: caller.hostId,
      incarnation: caller.incarnation,
      attempt,
      expiresAtMs: clockMs + LEASE_MS,
    };
    const outcome = this.commit(staleRevision(work, p), () => {
      put(state, "work", p.workId, { ...work, attempts: attempt });
      put(state, "leases", p.workId, lease);
      put(state, "offers", p.offerId, {
        ...row(state, "offers", p.offerId),
        state: "claimed",
      });
      put(state, "claims", p.idempotencyKey, {
        workId: p.workId,
        attempt,
        request: p,
      });
      return [
        {
          kind: "recovery-log.append",
          entry: "work-granted",
          workId: String(p.workId),
          attempt,
        },
      ];
    });
    if (outcome instanceof Refusal) return outcome;
    return {
      status: 200,
      reply: this.granted(inv, req, lease, false),
      effects: outcome,
    };
  }

  workClaim(inv: Invocation): Outcome {
    const req = this.hostRequest(inv, [
      "expectedEvidenceRevision",
      "evaluationGeneration",
      "grantRevision",
    ]);
    if (req instanceof Refusal) return req;
    return (
      this.claimReplay(inv, req) ??
      this.claimChecks(inv, req) ??
      this.grantClaim(inv, req)
    );
  }

  /** An effect refusal: a 403 or 409 answered as `effect.refused`. */
  private effectRefused(
    body: unknown,
    req: HostRequest,
    refusal: Refusal,
  ): Outcome {
    if (refusal.status !== 403 && refusal.status !== 409) return refusal;
    const { p, work } = req;
    return {
      status: refusal.status,
      reply: envelope("effect.refused", body, {
        workId: p.workId,
        attempt: this.count(p.attempt),
        expectedEvidenceRevision: this.count(p.expectedEvidenceRevision),
        currentEvidenceRevision: this.count(work.evidenceRevision),
        code: refusal.code,
        reservationId: p.reservationId,
      }),
      effects: refusal.effects,
    };
  }

  /** The reservation, replay, lease, hold and proposal checks of a consume. */
  private consumeChecks(
    { state, caller, clockMs }: Invocation,
    { p, work }: HostRequest,
  ): Refusal | undefined {
    const reservation = row(state, "reservations", p.reservationId);
    const lease = row(state, "leases", p.workId);
    const proposal = row(
      state,
      "proposals",
      `${String(p.workId)}/${String(p.attempt)}`,
    );
    const push = reservation?.effectKind === "git.push";
    return first([
      refuseIf(
        reservation?.hostId !== caller.hostId ||
          reservation?.workId !== p.workId,
        404,
        "not-found",
        "unknown reservation",
      ),
      refuseIf(
        !this.faults.has("refusal") && reservation?.state !== "reserved",
        409,
        "already-consumed",
        "the reservation was consumed",
      ),
      refuseIf(
        num(reservation?.expiresAtMs) <= clockMs,
        409,
        "reservation-expired",
        "the reservation expired unconsumed",
      ),
      refuseIf(
        lease?.leaseId !== p.leaseId || lease?.attempt !== p.attempt,
        409,
        "lease-lost",
        "another lease holds the work",
      ),
      refuseIf(
        num(lease?.expiresAtMs) <= clockMs,
        409,
        "lease-expired",
        "the lease lapsed",
      ),
      refuseIf(work.hold !== null, 409, "work-stopped", "the work is held"),
      refuseIf(
        push && proposal?.patchDigest !== p.patchDigest,
        409,
        "proposal-mismatch",
        "no durable proposal for this patch",
      ),
    ]);
  }

  private admit(inv: Invocation, req: HostRequest): Outcome {
    const { state, caller, clockMs } = inv;
    const { p, host, work } = req;
    const reservation = row(state, "reservations", p.reservationId) ?? {};
    const kind = String(reservation.effectKind);
    const outcome = this.commit(staleRevision(work, p), () => {
      const effectState =
        kind === "launch" ? "possibly-started" : "possibly-sent";
      put(state, "reservations", p.reservationId, {
        ...reservation,
        state: effectState,
        invocationId: p.invocationId,
        consumedAtMs: clockMs,
      });
      return [
        {
          kind: "recovery-log.append",
          entry: "effect-consumed",
          reservationId: String(p.reservationId),
          invocationId: String(p.invocationId),
        },
      ];
    });
    if (outcome instanceof Refusal)
      return this.effectRefused(inv.body, req, outcome);
    const deadline = clockMs + (EVIDENCE_MS[kind] ?? WRITE_EVIDENCE_MS);
    const leaseEnds = num(row(state, "leases", p.workId)?.expiresAtMs);
    return {
      status: 200,
      reply: envelope("effect.admitted", inv.body, {
        instanceId: row(state, "instance", "hub")?.instanceId,
        reservationId: p.reservationId,
        invocationId: p.invocationId,
        effectKind: kind,
        effectDigest: reservation.effectDigest,
        hostId: caller.hostId,
        incarnation: caller.incarnation,
        authorityGeneration: this.count(host.authorityGeneration),
        grantRevision: this.count(host.grantRevision),
        admittedAtMs: clockMs,
        receiptExpiresAtMs: Math.min(leaseEnds, deadline),
        evidenceDeadlineAtMs: deadline,
      }),
      effects: outcome,
    };
  }

  effectConsume(inv: Invocation): Outcome {
    const req = this.hostRequest(inv, [
      "attempt",
      "grantRevision",
      "expectedEvidenceRevision",
      "journalTipSeq",
    ]);
    if (req instanceof Refusal) {
      const p = payloadOf(inv.body);
      const work = row(inv.state, "work", p.workId) ?? {};
      return this.effectRefused(inv.body, { p, host: {}, work }, req);
    }
    const refusal = this.consumeChecks(inv, req);
    return refusal
      ? this.effectRefused(inv.body, req, refusal)
      : this.admit(inv, req);
  }

  private recorded(inv: Invocation, request: Row, viewer: Row): Row {
    return envelope("request.recorded", inv.body, {
      requestId: request.requestId,
      requestRevision: this.count(request.requestRevision),
      state: "recorded",
      recordedAtMs: request.recordedAtMs,
      grantRevision: this.count(viewer.grantRevision),
      grantExpiresAtMs: viewer.grantExpiresAtMs,
      serverTimeMs: inv.clockMs,
    });
  }

  /** The viewer's grant, the work and the operate capability. */
  private viewerChecks(
    { state, caller, clockMs }: Invocation,
    p: Row,
  ): Refusal | undefined {
    const viewer = row(state, "viewers", caller.viewerId);
    const work = row(state, "work", p.workId);
    return first([
      integers(p, ["expectedEvidenceRevision"]),
      refuseIf(
        !(num(viewer?.grantExpiresAtMs) > clockMs),
        401,
        "token-revoked",
        "no live viewer grant",
      ),
      refuseIf(
        !this.grantHolds(viewer?.grantRevision, caller.grantRevision),
        403,
        "grant-stale",
        "grant revision is not the enabled one",
      ),
      refuseIf(!work, 404, "not-found", "unknown work"),
      refuseIf(
        !this.inScope(viewer?.operate, work?.repo),
        403,
        "outside-scope",
        "no work.operate on the repository",
      ),
    ]);
  }

  private hold(inv: Invocation, p: Row, viewer: Row): Outcome {
    const { state, caller, clockMs } = inv;
    const work = row(state, "work", p.workId) ?? {};
    const request = {
      requestId: `req-${digest([caller.viewerId, p.idempotencyKey]).slice(0, 16)}`,
      workId: p.workId,
      requestRevision: 1,
      recordedAtMs: clockMs,
      request: p,
    };
    const outcome = this.commit(staleRevision(work, p), () => {
      put(state, "work", p.workId, {
        ...work,
        hold: request.requestId,
        evaluationGeneration: num(work.evaluationGeneration) + 1,
      });
      for (const [id, offer] of Object.entries(state.offers ?? {}))
        if (
          isRecord(offer) &&
          offer.workId === p.workId &&
          offer.state === "live"
        )
          put(state, "offers", id, { ...offer, state: "cancelled" });
      put(state, "requests", p.idempotencyKey, request);
      return [
        {
          kind: "recovery-log.append",
          entry: "work-held",
          workId: String(p.workId),
        },
        {
          kind: "host.feed",
          event: "work.stopped",
          workId: String(p.workId),
          reason: "hold",
        },
      ];
    });
    if (outcome instanceof Refusal) return outcome;
    return {
      status: 200,
      reply: this.recorded(inv, request, viewer),
      effects: outcome,
    };
  }

  workHold(inv: Invocation): Outcome {
    const p = payloadOf(inv.body);
    const viewer = row(inv.state, "viewers", inv.caller.viewerId) ?? {};
    const prior = row(inv.state, "requests", p.idempotencyKey);
    return (
      this.viewerChecks(inv, p) ??
      this.replay(prior, p, () => ({
        status: 200,
        reply: this.recorded(inv, prior ?? {}, viewer),
        effects: [],
      })) ??
      this.hold(inv, p, viewer)
    );
  }
}

const ROUTES: Record<string, (s: StandIn, inv: Invocation) => Outcome> = {
  "POST /v1/epoch": (s, inv) => s.epochFetch(inv),
  "POST /v1/work/claim": (s, inv) => s.workClaim(inv),
  "POST /v1/effect/consume": (s, inv) => s.effectConsume(inv),
  "POST /feed/requests/hold": (s, inv) => s.workHold(inv),
};

/** The stand-in's handler for each route it answers, to mount through the skeleton. */
export function standInHandlers(
  faults: Iterable<Fault> = [],
): Readonly<Record<string, (invocation: Invocation) => Observation>> {
  const subject = new StandIn(new Set(faults));
  return Object.fromEntries(
    Object.keys(ROUTES).map((route) => [
      route,
      (invocation: Invocation) => subject.invoke({ ...invocation, route }),
    ]),
  );
}
