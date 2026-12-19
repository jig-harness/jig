// The test-only contract subject as a replay layer: the stand-in's handlers
// mounted on the test-only route skeleton, the same subject the independent
// contract cases run against. Only `work.claim` and `effect.consume` have a
// route. Before each step the subject's records are written from the model's
// state before that step (nothing carries over from an earlier answer), so
// every answer is judged on the model's own premises. Operations without a
// route are seeded or driven, and their facets are reported as not observed.

import { isRecord } from "../../../lib/record.ts";
import { loadProtocol, type Fault } from "../../design/hub-contract/cases.ts";
import type { HubState } from "../../design/hub-contract/judge.ts";
import type {
  ContractSubject,
  Invocation,
} from "../../design/hub-contract/stand-in.ts";
import { caseSubject } from "../../design/hub-controllers/subject.ts";
import type { HubEvent, StateSummary } from "../hub-admission-types.ts";
import { type AliasTable, refusal, unknownReservation } from "./aliases.ts";
import type { ReplayCase } from "./cases.ts";
import type {
  DecisionFacet,
  EffectsFacet,
  Facet,
  Observed,
} from "./compare.ts";
import type {
  OperationTable,
  Owed,
  ReplaySubject,
  Session,
  StepContext,
} from "./subject.ts";

const NOW_MS = 1_765_900_000_000;
const WORK = "w1";
const ALL_FACETS: readonly Facet[] = [
  "decision",
  "state",
  "durable",
  "effects",
];
const OPEN = new Set([
  "possibly-started",
  "possibly-sent",
  "running",
  "escalated",
]);

const owed = (issue: number, reason: string) =>
  ({ mode: "owed", issue, reason }) as const;
const seeded = { mode: "seeded", unobserved: ALL_FACETS } as const;
const driven = { mode: "driven", unobserved: ALL_FACETS } as const;
const answered = { mode: "answered" } as const;

/** How the contract subject handles each operation of the model. */
export const CONTRACT_OPERATIONS = {
  "grant.revoke": seeded,
  "grant.issue": seeded,
  "host.hello": owed(
    3532,
    "host sessions and incarnations have no contract route",
  ),
  "restore.fence": owed(3534, "the restore fence has no contract route"),
  "restore.open": owed(3534, "opening after a restore has no contract route"),
  "work.claim": answered,
  "lease.renew": owed(3559, "lease renewal has no contract route"),
  "lease.release": owed(3559, "lease release has no contract route"),
  "lease.expire": driven,
  "effect.reserve": seeded,
  "effect.consume": answered,
  "effect.admitted": seeded,
  "network.lose-reply": driven,
  "hub.crash": driven,
  "hub.recover": driven,
  "host.record-handoff": driven,
  "host.burn-unused": driven,
  "host.crash": driven,
  "host.launch": driven,
  "host.runtime-fence": seeded,
  "hub.verify-sender-exclusion": seeded,
  "hub.verify-destination-exclusion": seeded,
  "hub.confirm-authoritative-absent": seeded,
  "hub.confirm-authoritative-applied": seeded,
  "effect.reconcile": seeded,
  "effect.escalate": seeded,
  "effect.abandon": owed(
    3560,
    "abandoning a reservation has no contract route",
  ),
  "admin.effect.resolve": owed(
    3560,
    "administrator resolution has no contract route",
  ),
} as const satisfies OperationTable;

/** Contract refusal codes read as the model's, one table per operation. */
export const CONTRACT_ALIASES: AliasTable = {
  "effect.consume": [
    {
      from: "lease-expired",
      to: "lease-lost",
      reason:
        "the model's lease-lost covers a lease that lapsed as well as one another attempt holds",
    },
    {
      from: "not-found",
      to: "invalid-request",
      when: unknownReservation,
      reason:
        "the contract names a reservation it does not hold not-found; the model calls the request invalid",
    },
    {
      from: "grant-stale",
      to: "invalid-request",
      when: unknownReservation,
      reason:
        "the contract checks the host's grant before it looks a reservation up; the model checks that the reservation exists first",
    },
  ],
};

function holdsWithoutLease(previous: StateSummary) {
  return (
    previous.lease === null &&
    previous.reservations.some((r) => OPEN.has(r.state))
  );
}

function owedByContext(
  step: { event: HubEvent; decision: { kind: string } },
  previous: StateSummary,
): Owed | undefined {
  const { op } = step.event;
  if ((op === "work.claim" || op === "effect.consume") && previous.quarantine)
    return {
      issue: 3534,
      reason: "the contract handlers have no quarantine check",
    };
  if (op === "work.claim" && holdsWithoutLease(previous))
    return {
      issue: 3560,
      reason:
        "the stand-in holds exclusivity in the lease row only; an open effect holds nothing",
    };
  return undefined;
}

const hostId = (host: number) => String(host).repeat(32);
const hex = (n: number) => n.toString(16).padStart(32, "0");
const leaseHex = (id: number) => `1e${hex(id).slice(2)}`;
const incarnationOf = (n: number) => `inc-${n}`;

/** The contract's records for the model's state before a step. */
export function seedState(previous: StateSummary, event?: HubEvent): HubState {
  const hosts: Record<string, unknown> = {};
  for (const h of previous.hosts)
    hosts[hostId(h.host)] = {
      incarnation: incarnationOf(h.incarnation),
      grantRevision: h.enabledRevision,
      authorityGeneration: 7,
      scope: ["sandbox/app"],
    };
  const reservations: Record<string, unknown> = {};
  for (const r of previous.reservations)
    reservations[hex(r.id)] = {
      workId: WORK,
      attempt: r.attempt,
      leaseId: leaseHex(r.lease),
      hostId: hostId(r.host),
      effectKind: r.effectKind === "launch" ? "launch" : "pr.merge",
      effectDigest: `sha256:${"6".repeat(64)}`,
      state: r.state,
      expiresAtMs: NOW_MS + 60_000,
      ...(r.invocation === null ? {} : { invocationId: hex(r.invocation) }),
    };
  const leases: Record<string, unknown> = {};
  if (previous.lease)
    leases[WORK] = {
      workId: WORK,
      leaseId: leaseHex(previous.lease.id),
      hostId: hostId(previous.lease.host),
      incarnation: incarnationOf(previous.lease.incarnation),
      attempt: previous.lease.attempt,
      expiresAtMs: NOW_MS + 300_000,
    };
  return {
    instance: {
      hub: {
        instanceId: "hub-test-1",
        recoveryEpoch: 0,
        quarantineActive: previous.quarantine,
      },
    },
    hosts,
    work: {
      [WORK]: {
        repo: "sandbox/app",
        evidenceRevision: 81,
        evaluationGeneration: 12,
        attempts:
          event?.op === "work.claim"
            ? (event.attempt ?? 1) - 1
            : (previous.lease?.attempt ?? 0),
        hold: null,
        target: PR_BRANCH,
      },
    },
    leases,
    offers: offerFor(event, previous),
    claims: {},
    reservations,
    proposals: {},
  };
}

/** The live offer a claim answers: bound to the claiming host and its current incarnation. */
function offerFor(event: HubEvent | undefined, previous?: StateSummary) {
  if (event?.op !== "work.claim") return {};
  const host = event.host ?? 1;
  const model = previous?.hosts.find((h) => h.host === host);
  return {
    [hex(event.attempt ?? 0)]: {
      workId: WORK,
      hostId: hostId(host),
      incarnation: incarnationOf(model?.incarnation ?? 1),
      evaluationGeneration: 12,
      state: "live",
    },
  };
}

const PR_BRANCH = {
  targetKind: "pr-branch",
  prNumber: 7,
  branch: "jig/feat-7",
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
};

interface Call {
  route: string;
  caller: Record<string, unknown>;
  body: unknown;
}

function callerFor(host: number, previous: StateSummary) {
  const model = previous.hosts.find((h) => h.host === host);
  return {
    credential: "dispatcher",
    hostId: hostId(host),
    incarnation: incarnationOf(model?.incarnation ?? 1),
  };
}

const PRECONDITIONS = { workId: WORK, expectedEvidenceRevision: 81 };

function claimCall(event: HubEvent, previous: StateSummary, index: number) {
  return {
    route: "POST /v1/work/claim",
    caller: callerFor(event.host ?? 1, previous),
    body: {
      kind: "work.claim",
      v: 1,
      id: `wc-${index}`,
      payload: {
        ...PRECONDITIONS,
        idempotencyKey: `claim-${index}`,
        offerId: hex(event.attempt ?? 0),
        evaluationGeneration: 12,
        grantRevision: event.grantRevision ?? 0,
      },
    },
  };
}

/** The reservation a consume names, or one no reserve created, worded for the
    current lease. */
function consumedReservation(event: HubEvent, previous: StateSummary) {
  const { lease } = previous;
  return (
    previous.reservations[event.reservation ?? -1] ?? {
      host: event.host ?? 1,
      attempt: lease?.attempt ?? 1,
      lease: lease?.id ?? 0,
      grantRevision: 1,
    }
  );
}

function consumeCall(event: HubEvent, previous: StateSummary, index: number) {
  const res = consumedReservation(event, previous);
  return {
    route: "POST /v1/effect/consume",
    caller: callerFor(event.host ?? res.host, previous),
    body: {
      kind: "effect.consume",
      v: 1,
      id: `ec-${index}`,
      payload: {
        ...PRECONDITIONS,
        attempt: res.attempt,
        leaseId: leaseHex(res.lease),
        grantRevision: res.grantRevision,
        reservationId: hex(event.reservation ?? 0),
        invocationId: hex(event.invocation ?? 0),
        journalTipSeq: 41,
        journalTipDigest: `sha256:${"3".repeat(64)}`,
      },
    },
  };
}

const callFor = (event: HubEvent, previous: StateSummary, index: number) =>
  event.op === "work.claim"
    ? claimCall(event, previous, index)
    : consumeCall(event, previous, index);

function payloadOf(value: unknown): Record<string, unknown> {
  const payload = isRecord(value) ? value.payload : undefined;
  return isRecord(payload) ? payload : {};
}

function decisionOf(reply: unknown, ctx: StepContext): DecisionFacet {
  const kind = isRecord(reply) ? reply.kind : undefined;
  const payload = payloadOf(reply);
  if (kind === "work.granted") return { kind: "claimed" };
  if (kind === "effect.admitted")
    return {
      kind: "admitted",
      invocation: Number.parseInt(String(payload.invocationId), 16),
    };
  return refusal(CONTRACT_ALIASES, String(payload.code), ctx);
}

/** The stand-in reports every effect it performs. These handlers may only
    append to the recovery log, so an effect of any other kind is an error. */
function effectsOf(effects: readonly { kind: string }[]): EffectsFacet {
  const stray = effects.find((e) => e.kind !== "recovery-log.append");
  if (stray)
    throw new Error(`The contract subject performed an effect: ${stray.kind}`);
  return {
    logAppended: effects.length > 0,
    receipts: 0,
    handoffs: 0,
    launches: 0,
  };
}

function readObserved(state: HubState, hosts: readonly number[]) {
  const lease = state.leases?.[WORK];
  const live = isRecord(lease) && Number(lease.expiresAtMs) > NOW_MS;
  const held = live
    ? { attempt: Number(lease.attempt), host: Number(String(lease.hostId)[0]) }
    : null;
  const rows = Object.entries(state.reservations ?? {})
    .map(([key, value]) => ({
      id: Number.parseInt(key, 16),
      row: isRecord(value) ? value : {},
    }))
    .sort((a, b) => a.id - b.id);
  return {
    state: {
      grants: hosts.map((host) => {
        const row = state.hosts?.[hostId(host)];
        const rev = isRecord(row) ? row.grantRevision : null;
        return { host, enabled: typeof rev === "number" ? rev : null };
      }),
      lease: held,
      reservations: rows.map(({ id, row }) => ({
        id,
        phase: String(row.state),
      })),
    },
    durable: {
      lease: held,
      reservations: rows.map(({ id, row }) => ({
        id,
        state: String(row.state),
        invocation:
          typeof row.invocationId === "string"
            ? Number.parseInt(row.invocationId, 16)
            : null,
      })),
    },
  };
}

class ContractSession implements Session {
  private readonly subject: ContractSubject;
  private readonly validate: (call: Call) => void;

  constructor(subject: ContractSubject, validate: (call: Call) => void) {
    this.subject = subject;
    this.validate = validate;
  }

  async act(ctx: StepContext): Promise<Observed> {
    const { event } = ctx.step;
    if (ctx.rule.mode !== "answered") return {};
    const call = callFor(event, ctx.previous, ctx.index);
    this.validate(call);
    const invocation: Invocation = {
      route: call.route,
      clockMs: NOW_MS,
      state: seedState(ctx.previous, event),
      caller: call.caller,
      body: call.body,
    };
    const seen = this.subject.invoke(invocation);
    const hosts = [...new Set([...ctx.step.state.hosts.map((h) => h.host)])];
    return {
      decision: decisionOf(seen.reply, ctx),
      ...readObserved(seen.state, hosts),
      effects: effectsOf(seen.effects),
    };
  }

  close() {
    // The stand-in is in memory and holds nothing open.
  }
}

/** The registry's request schema each answered operation's request must pass. */
const REQUEST_OPERATION = {
  "work.claim": "OP-HOST-04",
  "effect.consume": "OP-EFF-02",
} as const;

export function contractSubject(root: string) {
  const make = caseSubject(root);
  const protocol = loadProtocol(root);
  const validate = (call: Call) => {
    const body = isRecord(call.body) ? call.body : {};
    const op = REQUEST_OPERATION[body.kind as keyof typeof REQUEST_OPERATION];
    const ref = protocol.registry.get(op ?? "")?.requestSchemaRef;
    const errors = ref ? protocol.validate(ref, call.body) : undefined;
    if (errors === undefined || errors.length > 0)
      throw new Error(
        `The replay built a request the registry rejects: ${errors?.join("; ") ?? "no schema"}`,
      );
  };
  return (faults: readonly Fault[] = []): ReplaySubject => ({
    name: faults.length === 0 ? "contract" : `contract(${faults.join(",")})`,
    operations: CONTRACT_OPERATIONS,
    owedByContext,
    async open(_case: ReplayCase): Promise<Session> {
      return new ContractSession(make(faults), validate);
    },
  });
}
