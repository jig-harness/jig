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
import { refusal } from "./aliases.ts";
import { ReplayCaseError, type ReplayCase } from "./cases.ts";
import type {
  DecisionFacet,
  EffectsFacet,
  Observed,
  Revision,
} from "./compare.ts";
import {
  CONTRACT_ALIASES,
  CONTRACT_GAPS,
  CONTRACT_OPERATIONS,
  CONTRACT_PROJECTIONS,
  contractOwed,
} from "./contract-rules.ts";
import type { ReplaySubject, Session, StepContext } from "./subject.ts";

const NOW_MS = 1_765_900_000_000;
const WORK = "w1";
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
  if (typeof payload.code !== "string" || payload.code === "internal-defect")
    throw new ReplayCaseError(
      `The contract subject gave no contract reply: ${String(payload.reason ?? kind)}`,
    );
  return refusal(CONTRACT_ALIASES, payload.code, ctx);
}

/** The stand-in reports every effect it performs. These handlers may only
    append to the recovery log, so an effect of any other kind is an error. */
function effectsOf(effects: readonly { kind: string }[]): EffectsFacet {
  const stray = effects.find((e) => e.kind !== "recovery-log.append");
  if (stray)
    throw new ReplayCaseError(
      `The contract subject performed an effect: ${stray.kind}`,
    );
  return {
    logAppended: effects.length > 0,
    receipts: 0,
    handoffs: 0,
    launches: 0,
  };
}

/** The grant a host record holds; a missing or malformed record reads as a text
    that equals no model revision, never as no grant. */
function grantOf(row: unknown): Revision | null {
  const revision = isRecord(row) ? row.grantRevision : undefined;
  return typeof revision === "number" || revision === null
    ? revision
    : "no readable host record";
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
      grants: hosts.map((host) => ({
        host,
        enabled: grantOf(state.hosts?.[hostId(host)]),
      })),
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
        attempt: Number(row.attempt),
        host: Number(String(row.hostId)[0]),
        effectKind:
          row.effectKind === "pr.merge"
            ? "external-write"
            : String(row.effectKind),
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
      throw new ReplayCaseError(
        `The replay built a request the registry rejects: ${errors?.join("; ") ?? "no schema"}`,
      );
  };
  return (faults: readonly Fault[] = []): ReplaySubject => ({
    name: faults.length === 0 ? "contract" : `contract(${faults.join(",")})`,
    operations: CONTRACT_OPERATIONS,
    aliases: CONTRACT_ALIASES,
    fieldGaps: CONTRACT_GAPS,
    projections: CONTRACT_PROJECTIONS,
    owedByContext: contractOwed,
    async open(_case: ReplayCase): Promise<Session> {
      return new ContractSession(make(faults), validate);
    },
  });
}
