/**
 * A stand-in subject for the hosted Hub's independent contract cases. No Hub
 * handler exists yet, so this small deterministic subject answers the routes
 * the cases call, from the catalog's rules, so the suite can show it catches
 * each deliberate fault before any handler is built. The test-only route
 * skeleton replaces it as the subject; the cases and the judge stay.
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
import { isRecord } from "../../../lib/record.ts";
import { canonical } from "../../../design/hub-storage/replay-delivery.ts";
import type { Caller, Fault } from "./cases.ts";
import type { Effect, HubState, Observation } from "./judge.ts";

/** One request, as a subject receives it: no expectation travels with it. */
export interface Invocation {
  readonly route: string;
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

const digest = (value: unknown): string =>
  createHash("sha256").update(canonical(value)).digest("hex");

function row(state: HubState, table: string, key: unknown): Row | undefined {
  const value = state[table]?.[String(key)];
  return isRecord(value) ? value : undefined;
}

function put(state: HubState, table: string, key: string, value: Row): void {
  state[table] = { ...(state[table] ?? {}), [key]: value };
}

const num = (value: unknown): number =>
  typeof value === "number" ? value : NaN;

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

  private replayGuard(): boolean {
    return !this.faults.has("refusal");
  }

  /** Run the last check and the writes as one transaction. */
  private commit(
    last: () => Refusal | undefined,
    write: () => Effect[],
  ): Effect[] | Refusal {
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
    const run = { ...invocation, state };
    const handler = ROUTES[invocation.route];
    const outcome = handler
      ? handler(this, run)
      : new Refusal(404, "not-found", `no route ${invocation.route}`);
    if (outcome instanceof Refusal) {
      return {
        status: outcome.status,
        reply: envelope("error", invocation.body, {
          code: outcome.code,
          reason: outcome.reason,
        }),
        state,
        effects: outcome.effects,
      };
    }
    return {
      status: outcome.status,
      reply: outcome.reply,
      state,
      effects: outcome.effects,
    };
  }

  epochFetch({ state, clockMs, body }: Invocation): Reply | Refusal {
    const p = payloadOf(body);
    const hub = row(state, "instance", "hub") ?? {};
    if (
      p.expectedInstanceId !== undefined &&
      p.expectedInstanceId !== hub.instanceId
    )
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

  private granted(
    inv: Invocation,
    work: Row,
    lease: Row,
    replayed: boolean,
  ): Row {
    const host = row(inv.state, "hosts", inv.caller.hostId) ?? {};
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

  workClaim(inv: Invocation): Reply | Refusal {
    const { state, caller, clockMs } = inv;
    const p = payloadOf(inv.body);
    const typed = integers(p, [
      "expectedEvidenceRevision",
      "evaluationGeneration",
      "grantRevision",
    ]);
    if (typed) return typed;
    const host = row(state, "hosts", caller.hostId);
    if (!host) return new Refusal(401, "credential-revoked", "unknown host");
    if (host.incarnation !== caller.incarnation)
      return new Refusal(
        409,
        "incarnation-fenced",
        "a later incarnation is active",
      );
    const work = row(state, "work", p.workId);
    if (!work) return new Refusal(404, "unknown-target", "unknown work");
    if (!this.grantHolds(host.grantRevision, p.grantRevision))
      return new Refusal(
        403,
        "grant-stale",
        "grant revision is not the enabled one",
      );
    if (!this.inScope(host.scope, work.repo))
      return new Refusal(403, "outside-scope", "work outside the host's scope");
    const key = String(p.idempotencyKey);
    const prior = row(state, "claims", key);
    if (prior && this.replayGuard()) {
      if (digest(prior.request) !== digest(p))
        return new Refusal(409, "key-reused", "same key, different claim");
      const lease = row(state, "leases", prior.workId);
      if (
        lease &&
        lease.attempt === prior.attempt &&
        num(lease.expiresAtMs) > clockMs
      )
        return {
          status: 200,
          reply: this.granted(inv, work, lease, true),
          effects: [],
        };
      return new Refusal(409, "lease-expired", "the claimed lease lapsed");
    }
    const offer = row(state, "offers", p.offerId);
    if (
      offer?.state !== "live" ||
      offer.hostId !== caller.hostId ||
      offer.incarnation !== caller.incarnation ||
      offer.workId !== p.workId
    )
      return new Refusal(
        409,
        "offer-expired",
        "the offer is not live for this host",
      );
    if (p.evaluationGeneration !== work.evaluationGeneration)
      return new Refusal(409, "stale-generation", "a newer evaluation exists");
    if (work.hold !== null)
      return new Refusal(409, "work-stopped", "the work is held");
    const live = row(state, "leases", p.workId);
    if (live && num(live.expiresAtMs) > clockMs)
      return new Refusal(
        409,
        "exclusivity-held",
        "another attempt holds the work",
      );
    const attempt = num(work.attempts) + 1;
    const lease = {
      workId: p.workId,
      leaseId: digest(["lease", p.workId, attempt]).slice(0, 32),
      hostId: caller.hostId,
      incarnation: caller.incarnation,
      attempt,
      expiresAtMs: clockMs + LEASE_MS,
    };
    const outcome = this.commit(
      () =>
        work.evidenceRevision === p.expectedEvidenceRevision
          ? undefined
          : new Refusal(409, "stale-revision", "the work advanced"),
      () => {
        put(state, "work", String(p.workId), { ...work, attempts: attempt });
        put(state, "leases", String(p.workId), lease);
        put(state, "offers", String(p.offerId), { ...offer, state: "claimed" });
        put(state, "claims", key, { workId: p.workId, attempt, request: p });
        return [
          {
            kind: "recovery-log.append",
            entry: "work-granted",
            workId: String(p.workId),
            attempt,
          },
        ];
      },
    );
    if (outcome instanceof Refusal) return outcome;
    return {
      status: 200,
      reply: this.granted(inv, work, lease, false),
      effects: outcome,
    };
  }

  private effectRefused(
    body: unknown,
    p: Row,
    work: Row | undefined,
    refusal: Refusal,
  ): Reply {
    const { status, code } = refusal;
    return {
      status,
      reply: envelope("effect.refused", body, {
        workId: p.workId,
        attempt: this.count(p.attempt),
        expectedEvidenceRevision: this.count(p.expectedEvidenceRevision),
        currentEvidenceRevision: this.count(work?.evidenceRevision),
        code,
        reservationId: p.reservationId,
      }),
      effects: refusal.effects,
    };
  }

  effectConsume(inv: Invocation): Reply | Refusal {
    const { state, caller, clockMs, body } = inv;
    const p = payloadOf(body);
    const typed = integers(p, [
      "attempt",
      "grantRevision",
      "expectedEvidenceRevision",
      "journalTipSeq",
    ]);
    if (typed) return typed;
    const host = row(state, "hosts", caller.hostId);
    if (!host) return new Refusal(401, "credential-revoked", "unknown host");
    if (host.incarnation !== caller.incarnation)
      return new Refusal(
        409,
        "incarnation-fenced",
        "a later incarnation is active",
      );
    const work = row(state, "work", p.workId);
    const refuse = (status: number, code: string): Reply =>
      this.effectRefused(body, p, work, new Refusal(status, code, code));
    if (!this.grantHolds(host.grantRevision, p.grantRevision))
      return refuse(403, "grant-stale");
    if (!work || !this.inScope(host.scope, work.repo))
      return refuse(403, "outside-scope");
    const reservation = row(state, "reservations", p.reservationId);
    if (
      !reservation ||
      reservation.hostId !== caller.hostId ||
      reservation.workId !== p.workId
    )
      return new Refusal(404, "not-found", "unknown reservation");
    if (this.replayGuard() && reservation.state !== "reserved")
      return refuse(409, "already-consumed");
    const lease = row(state, "leases", p.workId);
    if (!lease || lease.leaseId !== p.leaseId || lease.attempt !== p.attempt)
      return refuse(409, "lease-lost");
    if (num(lease.expiresAtMs) <= clockMs) return refuse(409, "lease-expired");
    if (work.hold !== null) return refuse(409, "work-stopped");
    const kind = String(reservation.effectKind);
    const proposal = row(
      state,
      "proposals",
      `${String(p.workId)}/${String(p.attempt)}`,
    );
    if (kind === "git.push" && proposal?.patchDigest !== p.patchDigest)
      return refuse(409, "proposal-mismatch");
    const outcome = this.commit(
      () =>
        work.evidenceRevision === p.expectedEvidenceRevision
          ? undefined
          : new Refusal(409, "stale-revision", "the work advanced"),
      () => {
        put(state, "reservations", String(p.reservationId), {
          ...reservation,
          state: kind === "launch" ? "possibly-started" : "possibly-sent",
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
      },
    );
    if (outcome instanceof Refusal)
      return this.effectRefused(body, p, work, outcome);
    const deadline = clockMs + (EVIDENCE_MS[kind] ?? WRITE_EVIDENCE_MS);
    return {
      status: 200,
      reply: envelope("effect.admitted", body, {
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
        receiptExpiresAtMs: Math.min(num(lease.expiresAtMs), deadline),
        evidenceDeadlineAtMs: deadline,
      }),
      effects: outcome,
    };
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

  workHold(inv: Invocation): Reply | Refusal {
    const { state, caller, clockMs } = inv;
    const p = payloadOf(inv.body);
    const typed = integers(p, ["expectedEvidenceRevision"]);
    if (typed) return typed;
    const viewer = row(state, "viewers", caller.viewerId);
    if (!viewer || num(viewer.grantExpiresAtMs) <= clockMs)
      return new Refusal(401, "token-revoked", "no live viewer grant");
    if (!this.grantHolds(viewer.grantRevision, caller.grantRevision))
      return new Refusal(
        403,
        "grant-stale",
        "grant revision is not the enabled one",
      );
    const work = row(state, "work", p.workId);
    if (!work) return new Refusal(404, "not-found", "unknown work");
    if (!this.inScope(viewer.operate, work.repo))
      return new Refusal(
        403,
        "outside-scope",
        "no work.operate on the repository",
      );
    const key = String(p.idempotencyKey);
    const prior = row(state, "requests", key);
    if (prior && this.replayGuard()) {
      if (digest(prior.request) !== digest(p))
        return new Refusal(409, "key-reused", "same key, different request");
      return {
        status: 200,
        reply: this.recorded(inv, prior, viewer),
        effects: [],
      };
    }
    const request = {
      requestId: `req-${digest([caller.viewerId, key]).slice(0, 16)}`,
      workId: p.workId,
      requestRevision: 1,
      recordedAtMs: clockMs,
      request: p,
    };
    const outcome = this.commit(
      () =>
        work.evidenceRevision === p.expectedEvidenceRevision
          ? undefined
          : new Refusal(409, "stale-revision", "the work advanced"),
      () => {
        put(state, "work", String(p.workId), {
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
        put(state, "requests", key, request);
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
      },
    );
    if (outcome instanceof Refusal) return outcome;
    return {
      status: 200,
      reply: this.recorded(inv, request, viewer),
      effects: outcome,
    };
  }
}

function payloadOf(body: unknown): Row {
  const payload = isRecord(body) ? body.payload : undefined;
  return isRecord(payload) ? payload : {};
}

/** A refusal when a counter the request carries is not an integer. */
function integers(p: Row, fields: readonly string[]): Refusal | undefined {
  const bad = fields.find((f) => !Number.isSafeInteger(p[f]));
  return bad === undefined
    ? undefined
    : new Refusal(400, "invalid-request", `${bad} must be an integer`);
}

const ROUTES: Record<string, (s: StandIn, inv: Invocation) => Reply | Refusal> =
  {
    "POST /v1/epoch": (s, inv) => s.epochFetch(inv),
    "POST /v1/work/claim": (s, inv) => s.workClaim(inv),
    "POST /v1/effect/consume": (s, inv) => s.effectConsume(inv),
    "POST /feed/requests/hold": (s, inv) => s.workHold(inv),
  };

/** The stand-in subject, with the named deliberate faults switched on. */
export function standIn(faults: Iterable<Fault> = []): ContractSubject {
  return new StandIn(new Set(faults));
}
