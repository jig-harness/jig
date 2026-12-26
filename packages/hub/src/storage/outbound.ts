// Scope: what the Hub must not forget about a dependency it calls: the circuit
// breaker's hold and the requests already granted from the hour's allowance.
// Both are versioned event_record entries of the work partition, one entity per
// registered key, and the highest revision is the current one
// (design/hub-storage/README.md, "Outbound holds").
import { isJsonObject } from "@jig/protocol/bindings/cli";
import { sql } from "drizzle-orm/sql";
import type { BreakerRecord } from "../core/breaker.ts";
import { FAR_AHEAD_MS } from "../core/outbound-budget.ts";
import {
  changed,
  type Decision,
  first,
  HubStorageError,
  identifier,
  type Mutate,
  type Queries,
  readQuery,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "./connection.ts";
import {
  appendEvent,
  decodeEvent,
  type SourceEvent,
  type StoredEvent,
} from "./source-events.ts";

const WORK = "work";

/** A registered key and the destination it names for as long as it exists. */
export interface OutboundKey {
  readonly key: string;
  readonly destination: string;
  /** Earlier unscoped key whose records for the same destination carry over. */
  readonly legacyKey?: string | undefined;
}

type OutboundFamily = "breaker" | "outbound-budget";

function invalid(what: string): never {
  throw new HubStorageError("invalid-database", `invalid stored ${what}`);
}

/** The current entry of a key, or undefined when it never had one. An entry
 * that cannot be decoded, or that was written for another destination, is
 * refused: an earlier revision never stands in for it. */
function latest(
  db: Queries,
  family: OutboundFamily,
  { key, destination }: OutboundKey,
): SourceEvent | undefined {
  const row = first<StoredEvent & { readonly binding: string }>(
    db,
    sql`SELECT revision,binding,occurred_ms,body FROM event_record
      WHERE p=${WORK} AND family=${family} AND entity=${identifier(key)}
      ORDER BY revision DESC LIMIT 1`,
  );
  if (!row) return undefined;
  if (row.binding !== destination) invalid("outbound registration");
  return decodeEvent(row);
}

/** Latest entry of an optional legacy key when written for the same destination.
 * An entry for another destination belongs to a different site and is ignored. */
function latestLegacy(
  db: Queries,
  family: OutboundFamily,
  { key, destination, legacyKey }: OutboundKey,
): SourceEvent | undefined {
  if (legacyKey === undefined || legacyKey === key) return undefined;
  const row = first<StoredEvent & { readonly binding: string }>(
    db,
    sql`SELECT revision,binding,occurred_ms,body FROM event_record
      WHERE p=${WORK} AND family=${family} AND entity=${identifier(legacyKey)}
      ORDER BY revision DESC LIMIT 1`,
  );
  if (!row || row.binding !== destination) return undefined;
  return decodeEvent(row);
}

function append(
  db: Queries,
  family: OutboundFamily,
  { key, destination }: OutboundKey,
  occurredAtMs: number,
  body: Readonly<Record<string, unknown>>,
) {
  appendEvent(db, {
    partition: WORK,
    family,
    entity: identifier(key),
    binding: identifier(destination),
    occurredAtMs: safeInteger(occurredAtMs, "outbound decision time"),
    body,
  });
}

type HoldState =
  | { readonly kind: "closed" }
  | {
      readonly kind: "open" | "operator" | "half-open";
      readonly cause: string;
      readonly heldSinceAtMs: number;
      readonly nextProbeAtMs: number | null;
      readonly probe: BreakerRecord["probe"];
    };

function holdState(record: BreakerRecord): HoldState {
  if (record.state === "closed") return { kind: "closed" };
  if (record.cause === null || record.heldSinceAtMs === null)
    throw new HubStorageError("invalid-input", "a hold needs a cause and age");
  return {
    kind: record.state,
    cause: record.cause,
    heldSinceAtMs: record.heldSinceAtMs,
    nextProbeAtMs: record.nextProbeAtMs,
    probe: record.probe,
  };
}

function storedCause(value: unknown): NonNullable<BreakerRecord["cause"]> {
  return value === "unreachable" || value === "server-fault"
    ? value
    : invalid("hold cause");
}

function storedProbe(value: unknown): NonNullable<BreakerRecord["probe"]> {
  if (!isJsonObject(value) || typeof value.owner !== "string")
    return invalid("probe lease");
  return {
    owner: storedIdentifier(value.owner),
    coordinatorFence: storedInteger(
      value.coordinatorFence,
      "probe coordinator fence",
    ),
    expiresAtMs: storedInteger(value.expiresAtMs, "probe expiry"),
  };
}

const CLOSED = {
  state: "closed",
  cause: null,
  heldSinceAtMs: null,
  nextProbeAtMs: null,
  probe: null,
} as const;

type HoldFields = Pick<
  BreakerRecord,
  "state" | "cause" | "heldSinceAtMs" | "nextProbeAtMs" | "probe"
>;

/** The hold fields of a record. Each state has exactly the fields it needs. */
function decodeState(state: unknown): HoldFields {
  if (!isJsonObject(state)) return invalid("hold state");
  const { kind } = state;
  if (kind === "closed") return CLOSED;
  if (kind !== "open" && kind !== "operator" && kind !== "half-open")
    return invalid("hold state");
  const held: Pick<HoldFields, "state" | "cause" | "heldSinceAtMs"> = {
    state: kind,
    cause: storedCause(state.cause),
    heldSinceAtMs: storedInteger(state.heldSinceAtMs, "hold start"),
  };
  if (kind === "operator") return { ...held, nextProbeAtMs: null, probe: null };
  return {
    ...held,
    nextProbeAtMs: storedInteger(state.nextProbeAtMs, "next probe"),
    probe: kind === "half-open" ? storedProbe(state.probe) : null,
  };
}

function decodeBreaker(
  key: string,
  event: SourceEvent,
  revision = event.revision,
): BreakerRecord {
  const { recoveryEpoch, probeGeneration, backoffStep, state } = event.body;
  return {
    key,
    revision,
    recoveryEpoch: storedInteger(recoveryEpoch, "breaker recovery epoch"),
    probeGeneration: storedInteger(probeGeneration, "probe generation"),
    failures: storedInteger(backoffStep, "backoff step"),
    ...decodeState(state),
  };
}

const earlierTime = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.min(a, b);

const dueTime = (record: BreakerRecord) =>
  Math.max(record.nextProbeAtMs ?? 0, record.probe?.expiresAtMs ?? 0);

type SharedCounters = Pick<
  BreakerRecord,
  "key" | "revision" | "recoveryEpoch" | "probeGeneration" | "failures"
>;

function mergeAutomaticHolds(
  base: SharedCounters,
  current: BreakerRecord,
  legacy: BreakerRecord,
): BreakerRecord {
  const heldSinceAtMs = earlierTime(
    current.heldSinceAtMs,
    legacy.heldSinceAtMs,
  );
  const currentDue = dueTime(current);
  const legacyDue = dueTime(legacy);
  const nextProbeAtMs = Math.max(
    current.nextProbeAtMs ?? 0,
    legacy.nextProbeAtMs ?? 0,
  );
  const winner = currentDue >= legacyDue ? current : legacy;
  if (winner.state === "half-open" && winner.probe)
    return { ...winner, ...base, heldSinceAtMs, nextProbeAtMs };
  return {
    ...base,
    state: "open",
    cause: current.cause ?? legacy.cause,
    heldSinceAtMs,
    nextProbeAtMs: Math.max(currentDue, legacyDue),
    probe: null,
  };
}

/** Merge a scoped record with a same-destination legacy record without losing a
 * hold: operator holds beat automatic holds, and holds beat closed records. */
function mergeBreaker(
  current: BreakerRecord,
  legacy: BreakerRecord,
): BreakerRecord {
  const base: SharedCounters = {
    key: current.key,
    revision: current.revision,
    recoveryEpoch: Math.max(current.recoveryEpoch, legacy.recoveryEpoch),
    probeGeneration: Math.max(current.probeGeneration, legacy.probeGeneration),
    failures: Math.max(current.failures, legacy.failures),
  };
  if (current.state === "operator" || legacy.state === "operator") {
    const primary = current.state === "operator" ? current : legacy;
    return {
      ...base,
      state: "operator",
      cause: primary.cause,
      heldSinceAtMs: earlierTime(current.heldSinceAtMs, legacy.heldSinceAtMs),
      nextProbeAtMs: null,
      probe: null,
    };
  }
  if (current.state === "closed" && legacy.state === "closed")
    return { ...base, failures: 0, ...CLOSED };
  if (current.state === "closed") return { ...legacy, ...base };
  if (legacy.state === "closed") return { ...current, ...base };
  return mergeAutomaticHolds(base, current, legacy);
}

function breakerRecord(
  db: Queries,
  target: OutboundKey,
): BreakerRecord | undefined {
  const currentEvent = latest(db, "breaker", target);
  const legacyEvent = latestLegacy(db, "breaker", target);
  if (!currentEvent)
    return legacyEvent ? decodeBreaker(target.key, legacyEvent, 0) : undefined;
  if (!legacyEvent) return decodeBreaker(target.key, currentEvent);
  return mergeBreaker(
    decodeBreaker(target.key, currentEvent),
    decodeBreaker(target.key, legacyEvent),
  );
}

/** One block of requests to grant from a key's allowance for an hour. */
export interface OutboundGrant extends OutboundKey {
  /** When the hour starts that the requests are charged to. */
  readonly windowStartAtMs: number;
  /** The most the key may send in the hour. */
  readonly limit: number;
  /** What the caller needs now. Less than this grants nothing. */
  readonly atLeast: number;
  /** What to grant when that much is left. */
  readonly block: number;
  readonly nowMs: number;
  /** A shared ceiling debited in the same decision as this share. */
  readonly parent?: Pick<OutboundGrantFields, "key" | "legacyKey" | "limit"> & {
    /** A sibling share whose ungranted units this one must leave. */
    readonly reserve?: Pick<OutboundGrantFields, "key" | "legacyKey" | "limit">;
  };
}

type OutboundGrantFields = Pick<
  OutboundGrant,
  "key" | "destination" | "legacyKey" | "limit"
>;

export type OutboundGrantAnswer =
  | { readonly kind: "granted"; readonly units: number }
  | { readonly kind: "spent" }
  /** The next hour was already opened, before the clock went back. */
  | { readonly kind: "ahead"; readonly windowStartAtMs: number };

function eventBalance(event: SourceEvent | undefined, windowStartAtMs: number) {
  if (!event) return { granted: 0, ahead: 0 };
  const stored = storedInteger(event.body.windowStartAtMs, "budget window");
  const units = storedInteger(event.body.grantedUnits, "granted requests");
  return {
    granted: stored === windowStartAtMs ? units : 0,
    ahead:
      stored > windowStartAtMs && stored < windowStartAtMs + FAR_AHEAD_MS
        ? stored
        : 0,
  };
}

function grantBalance(
  db: Queries,
  target: OutboundGrantFields,
  windowStartAtMs: number,
) {
  const limit = safeInteger(target.limit, "outbound limit");
  const event = latest(db, "outbound-budget", target);
  const legacyEvent = latestLegacy(db, "outbound-budget", target);
  const current = eventBalance(event, windowStartAtMs);
  const legacy = eventBalance(legacyEvent, windowStartAtMs);
  const granted = current.granted + legacy.granted;
  return {
    event,
    legacyEvent,
    granted,
    left: limit - granted,
    ahead: Math.max(current.ahead, legacy.ahead),
  };
}

function pruneBudget(
  db: Queries,
  entity: string | undefined,
  event: SourceEvent | undefined,
) {
  if (!entity || !event) return;
  db.run(sql`DELETE FROM event_record WHERE p=${WORK}
    AND family='outbound-budget' AND entity=${entity}
    AND revision<=${event.revision}`);
}

function grantUnits(db: Queries, request: OutboundGrant): OutboundGrantAnswer {
  const windowStartAtMs = safeInteger(request.windowStartAtMs, "window start");
  const atLeast = safeInteger(request.atLeast, "outbound need", 1);
  const block = safeInteger(request.block, "outbound block", 1);
  const { parent, destination } = request;
  if (parent?.key === request.key)
    throw new HubStorageError(
      "invalid-input",
      "an outbound share must have a different key from its parent",
    );
  const targets = parent ? [request, { ...parent, destination }] : [request];
  const balances = targets.map((target) => ({
    target,
    ...grantBalance(db, target, windowStartAtMs),
  }));
  const ahead = Math.max(...balances.map(({ ahead }) => ahead));
  if (ahead) return { kind: "ahead", windowStartAtMs: ahead };
  const kept = parent?.reserve
    ? grantBalance(db, { ...parent.reserve, destination }, windowStartAtMs).left
    : 0;
  const units = Math.min(
    Math.max(atLeast, block),
    ...balances.map(({ target, left }) =>
      target === request ? left : left - Math.max(0, kept),
    ),
  );
  if (units < atLeast) return { kind: "spent" };
  for (const { target, event, legacyEvent, granted } of balances) {
    append(db, "outbound-budget", target, request.nowMs, {
      windowStartAtMs,
      grantedUnits: granted + units,
    });
    // The log keeps each grant, but only the latest count decides admission.
    pruneBudget(db, target.key, event);
    pruneBudget(db, target.legacyKey, legacyEvent);
  }
  return { kind: "granted", units };
}

/** What a decision came to: its answer, or why nothing was decided. */
export type OutboundDecision<Answer> =
  | { readonly ok: true; readonly answer: Answer }
  | Extract<Decision, { readonly ok: false }>
  | { readonly ok: false; readonly code: "aborted" };

type Writer = Mutate<Decision | Promise<Decision>>;

/** Run one decision. The signal is checked after it, with nothing between that
 * check and the append to the recovery log. */
async function decide<Answer>(
  mutate: Writer,
  run: (tx: Queries) => { readonly wrote: boolean; readonly answer: Answer },
  signal: AbortSignal | undefined,
): Promise<OutboundDecision<Answer>> {
  let decided: { readonly answer: Answer } | undefined;
  const outcome = await mutate(WORK, [], (tx) => {
    const { wrote, answer } = run(tx);
    if (signal?.aborted) return unchanged;
    decided = { answer };
    return wrote ? changed : unchanged;
  });
  if (!outcome.ok) return outcome;
  return decided
    ? { ok: true, answer: decided.answer }
    : { ok: false, code: "aborted" };
}

export function outboundOperations(db: Queries, mutate: Writer) {
  return {
    /** The committed breaker record of a key, or undefined when the key was
     * never held. Throws when the record is damaged. */
    breakerRecord: (target: OutboundKey) =>
      readQuery(() => breakerRecord(db, target)),

    /** Decide on the latest record of a key under the writer, and store what
     * the decision returns as its next revision. */
    decideBreaker<Answer>(
      target: OutboundKey,
      nowMs: () => number,
      decision: (current: BreakerRecord | undefined) => {
        readonly next: BreakerRecord | null;
        readonly answer: Answer;
      },
      signal?: AbortSignal,
    ): Promise<OutboundDecision<Answer>> {
      return decide(
        mutate,
        (tx) => {
          const { next, answer } = decision(breakerRecord(tx, target));
          if (next !== null) {
            const atMs = nowMs();
            append(tx, "breaker", target, atMs, {
              recoveryEpoch: next.recoveryEpoch,
              probeGeneration: next.probeGeneration,
              backoffStep: next.failures,
              state: holdState(next),
            });
            const legacyEvent = latestLegacy(tx, "breaker", target);
            if (
              legacyEvent &&
              target.legacyKey !== undefined &&
              decodeBreaker(target.key, legacyEvent).state !== "closed"
            )
              append(
                tx,
                "breaker",
                { key: target.legacyKey, destination: target.destination },
                atMs,
                {
                  recoveryEpoch: next.recoveryEpoch,
                  probeGeneration: next.probeGeneration,
                  backoffStep: 0,
                  state: { kind: "closed" },
                },
              );
          }
          return { wrote: next !== null, answer };
        },
        signal,
      );
    },

    /** Grant a block of requests from the hour's allowance of a key. The grant
     * is charged in full whatever becomes of the process that asked. */
    grantOutbound: (request: OutboundGrant, signal?: AbortSignal) =>
      decide(
        mutate,
        (tx) => {
          const answer = grantUnits(tx, request);
          return { wrote: answer.kind === "granted", answer };
        },
        signal,
      ),
  };
}
