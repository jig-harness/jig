// Replay the worked delivery (design/hosted-hub.md#worked-delivery) from
// fixtures/worked-delivery.json. Every message must pass its version 1
// request schema and the shared runtime rules before it is folded. The
// stream, each variation and their reversed and shuffled arrival orders
// must project the expected results; a repeated stream adds nothing.
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { isDeepStrictEqual } from "node:util";
import Ajv2020 from "ajv/dist/2020";
import { isRecord } from "../../lib/record.ts";
import { checkSharedRuntimeSemantics } from "../../tools/design/hub-protocol-semantics.ts";
import fixture from "./fixtures/worked-delivery.json";
import type { ChargeKey } from "./fold-delivery.ts";
import { byCodeUnit, type Projection, project } from "./project-delivery.ts";
import {
  type Arrival,
  canonical,
  type Ledger,
  type Message,
  openHub,
} from "./replay-delivery.ts";

type Verified = ChargeKey & { workId: string };
type Loose<T> = { [K in keyof T]?: T[K] | undefined };
interface Entry {
  label: string;
  at: number;
  caller: string;
  fixture?: string | undefined;
  from?: string | undefined;
  message?: Message | undefined;
  set?: Record<string, unknown> | undefined;
}
interface Variation {
  name: string;
  drop?: string[] | undefined;
  add?: Entry[] | undefined;
  verify?: Verified[] | undefined;
  /** Verdicts the hub published, replacing the ledger's. */
  verdicts?: Ledger["verdicts"] | undefined;
  /** Offers the hub authored, replacing the ledger's. */
  offers?: Ledger["offers"] | undefined;
  ordered?: boolean | undefined;
  /** Which message a divergent pair refuses depends on arrival order. */
  refusedAnyOf?: string[][] | undefined;
  expect: Loose<Projection>;
}
export interface WorkedDelivery {
  epochMs: number;
  epic: string;
  names: Record<string, string>;
  stateMapping: { revision: number; committed: string[]; done: string[] };
  ledger: Ledger;
  stream: Entry[];
  expected: Projection;
  cases: Variation[];
}
const workedDelivery: WorkedDelivery = fixture;

export function readWorkedDelivery(text: string): WorkedDelivery {
  const value: unknown = JSON.parse(text);
  assert(
    isRecord(value) &&
      typeof value.epochMs === "number" &&
      typeof value.epic === "string" &&
      isRecord(value.names) &&
      isRecord(value.stateMapping) &&
      isRecord(value.ledger) &&
      Array.isArray(value.stream) &&
      isRecord(value.expected) &&
      Array.isArray(value.cases),
    "invalid worked delivery fixture",
  );
  return value as unknown as WorkedDelivery;
}

function protocolOf(root: string): string {
  return root === resolvePath(import.meta.dir, "..", "..")
    ? join(import.meta.dir, "..", "hub-protocol")
    : join(root, "design", "hub-protocol");
}

function toMessage(value: unknown, label: string): Message {
  assert(
    isRecord(value) &&
      typeof value.kind === "string" &&
      typeof value.id === "string" &&
      isRecord(value.payload),
    `${label}: not a protocol message`,
  );
  return {
    kind: value.kind,
    v: Number(value.v),
    id: value.id,
    payload: value.payload,
  };
}

function setPath(target: unknown, path: string, value: unknown): void {
  const keys = path.split(".");
  const last = keys.pop() ?? "";
  let node = target;
  for (const key of keys)
    node = Array.isArray(node)
      ? node[Number(key)]
      : isRecord(node)
        ? node[key]
        : undefined;
  assert(isRecord(node) || Array.isArray(node), `no parent for ${path}`);
  if (Array.isArray(node)) node[Number(last)] = value;
  else node[last] = value;
}

/** Expand fixture references and overrides into concrete arrivals. */
function resolve(entries: readonly Entry[], protocol: string): Arrival[] {
  const byLabel = new Map<string, Message>();
  return entries.map((entry) => {
    const base = entry.message
      ? entry.message
      : entry.fixture
        ? toMessage(
            JSON.parse(
              readFileSync(
                join(protocol, "fixtures", "accepted", entry.fixture),
                "utf8",
              ),
            ),
            entry.label,
          )
        : byLabel.get(String(entry.from));
    assert(base, `${entry.label}: unknown base ${entry.from}`);
    const message = structuredClone(base);
    for (const [path, value] of Object.entries(entry.set ?? {}))
      setPath(message, path, value);
    if (!byLabel.has(entry.label)) byLabel.set(entry.label, message);
    return { label: entry.label, at: entry.at, caller: entry.caller, message };
  });
}

function validator(protocol: string) {
  // The protocol verifier checks the schemas themselves strictly; here they
  // only validate messages, so skip the costly schema self-validation.
  const ajv = new Ajv2020({
    strict: false,
    validateSchema: false,
    code: { optimize: false },
  });
  const ids = new Map<string, string>();
  const dir = join(protocol, "schemas");
  const registry: unknown = JSON.parse(
    readFileSync(join(dir, "registry.json"), "utf8"),
  );
  assert(
    isRecord(registry) && Array.isArray(registry.operations),
    "invalid operation registry",
  );
  const operations = registry.operations.filter(isRecord);
  for (const file of readdirSync(dir).filter((name) =>
    name.endsWith(".schema.json"),
  )) {
    const doc: unknown = JSON.parse(readFileSync(join(dir, file), "utf8"));
    assert(isRecord(doc) && typeof doc.$id === "string");
    ajv.addSchema(doc, doc.$id);
    ids.set(file, doc.$id);
  }
  return (arrival: Arrival) => {
    const { label, message } = arrival;
    const op = operations.find((entry) => entry.requestKind === message.kind);
    const [file = "", fragment = ""] = String(op?.requestSchemaRef).split("#");
    const validate = ajv.getSchema(`${ids.get(file)}#${fragment}`);
    assert(validate, `${label}: no request schema for ${message.kind}`);
    assert(validate(message), `${label}: ${ajv.errorsText(validate.errors)}`);
    assert.deepEqual(checkSharedRuntimeSemantics(message), [], label);
    checkClocks(message, arrival.at, label);
  };
}

/** Occurrence precedes observation, and observation precedes receipt. */
function checkClocks(node: unknown, bound: number, label: string): void {
  if (Array.isArray(node)) {
    for (const item of node) checkClocks(item, bound, label);
    return;
  }
  if (!isRecord(node)) return;
  const own = node.observedAtMs ?? node.completedAtMs;
  const next = typeof own === "number" ? own : bound;
  assert(next <= bound, `${label}: observed after receipt`);
  if (typeof node.occurredAtMs === "number")
    assert(
      node.occurredAtMs <= next,
      `${label}: ${node.occurredAtMs} after ${next}`,
    );
  for (const value of Object.values(node)) checkClocks(value, next, label);
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  let state = seed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function replay(
  worked: WorkedDelivery,
  arrivals: readonly Arrival[],
  verified: readonly Verified[],
  verdicts: Ledger["verdicts"],
  offers: Ledger["offers"],
): Projection {
  const hub = openHub(
    { ...worked.ledger, verdicts, offers },
    worked.epic,
    verified,
  );
  try {
    for (const arrival of arrivals) hub.apply(arrival);
    return project(hub, {
      ...worked,
      requiredChecks: worked.ledger.requiredChecks,
      verified,
    });
  } finally {
    hub.db.close();
  }
}

export interface Expectation {
  name: string;
  arrivals: readonly Arrival[];
  verified: readonly Verified[];
  verdicts: Ledger["verdicts"];
  offers: Ledger["offers"];
  expected: Projection;
  ordered: boolean;
  refusedAnyOf?: string[][] | undefined;
}

/** Every order a stream is replayed in: arrival order, or also scrambled. */
function ordersOf(
  arrivals: readonly Arrival[],
  ordered: boolean,
): [string, readonly Arrival[]][] {
  if (ordered) return [["arrival order", arrivals]];
  return [
    ["arrival order", arrivals],
    ["reversed", arrivals.toReversed()],
    ...[7, 11, 13].map((seed): [string, Arrival[]] => [
      `shuffle ${seed}`,
      shuffled(arrivals, seed),
    ]),
  ];
}

/** Which labels a replay refuses in this order: a later payload under the
 * same caller, kind and idempotency key has a different digest. */
function refusalOf(arrivals: readonly Arrival[]): string[] {
  const known = new Set([
    "tracker.observed",
    "forge.observed",
    "ci.observed",
    "work.result",
  ]);
  const seen = new Map<string, string>();
  const refused: string[] = [];
  for (const { label, caller, message } of arrivals) {
    if (!known.has(message.kind)) {
      refused.push(label);
      continue;
    }
    const key = JSON.stringify([
      caller,
      message.kind,
      String(message.payload.idempotencyKey),
    ]);
    const digest = canonical(message.payload);
    if (!seen.has(key)) {
      seen.set(key, digest);
    } else if (seen.get(key) !== digest) {
      refused.push(label);
    }
  }
  return [...new Set(refused)].sort(byCodeUnit);
}

/**
 * An order-dependent refusal is one of the outcomes the variation declares,
 * and it refuses at least what this order's divergent or unknown arrivals
 * demand; a declared refusal with another cause, such as an unleased
 * attempt, may come on top.
 */
function refusedAsDeclared(
  refused: readonly string[],
  declared: readonly (readonly string[])[],
  arrivals: readonly Arrival[],
): boolean {
  return (
    declared.some((one) => isDeepStrictEqual(refused, one)) &&
    refusalOf(arrivals).every((label) => refused.includes(label))
  );
}

/** Replay in every order and compare; returns the number of replays. */
function expectAll(worked: WorkedDelivery, e: Expectation): number {
  const orders = ordersOf(e.arrivals, e.ordered);
  for (const [order, list] of orders) {
    const actual = replay(worked, list, e.verified, e.verdicts, e.offers);
    assert.deepEqual(
      Object.keys(actual).sort(byCodeUnit),
      Object.keys(e.expected).sort(byCodeUnit),
    );
    // Name the variation, order and each differing measure.
    const differ = (Object.keys(e.expected) as (keyof Projection)[])
      .filter((key) =>
        key === "refused" && e.refusedAnyOf !== undefined
          ? !refusedAsDeclared(actual.refused, e.refusedAnyOf, list)
          : !isDeepStrictEqual(actual[key], e.expected[key]),
      )
      .map(
        (key) =>
          `  ${key}\n    expected ${JSON.stringify(e.expected[key])}\n    actual   ${JSON.stringify(actual[key])}`,
      );
    if (differ.length > 0)
      assert.fail(`${e.name} (${order}) differs:\n${differ.join("\n")}`);
  }
  return orders.length;
}

/** A variation's stream: the worked stream less its drops plus its additions. */
function variationOf(
  worked: WorkedDelivery,
  stream: readonly Arrival[],
  variation: Variation,
  check: (arrival: Arrival) => void,
  protocol: string,
): Expectation {
  const drop = new Set(variation.drop ?? []);
  for (const label of drop)
    assert(
      stream.some((arrival) => arrival.label === label),
      `${variation.name}: no ${label}`,
    );
  const added = resolve(
    [...worked.stream, ...(variation.add ?? [])],
    protocol,
  ).slice(stream.length);
  for (const arrival of added) check(arrival);
  return {
    name: variation.name,
    arrivals: [
      ...stream.filter((arrival) => !drop.has(arrival.label)),
      ...added,
    ].sort((a, b) => a.at - b.at),
    verified: [...worked.ledger.verifiedCharges, ...(variation.verify ?? [])],
    verdicts: variation.verdicts ?? worked.ledger.verdicts,
    offers: variation.offers ?? worked.ledger.offers,
    expected: { ...worked.expected, ...variation.expect } as Projection,
    ordered: variation.ordered ?? false,
    refusedAnyOf: variation.refusedAnyOf,
  };
}

/**
 * A variation delivered twice changes nothing, like the whole stream: the
 * second copy follows the complete first one, and an unordered variation is
 * still replayed in every order.
 */
export function deliveredTwice(one: Expectation): Expectation {
  return {
    ...one,
    name: `${one.name}, delivered twice`,
    arrivals: [...one.arrivals, ...one.arrivals],
  };
}

export function checkDelivery(
  worked = workedDelivery,
  root = resolvePath(import.meta.dir, "..", ".."),
): {
  variations: number;
  replays: number;
} {
  const protocol = protocolOf(root);
  const check = validator(protocol);
  const stream = resolve(worked.stream, protocol);
  stream.forEach((arrival, index) => {
    check(arrival);
    assert(
      index === 0 || (stream[index - 1]?.at ?? 0) <= arrival.at,
      `${arrival.label}: arrives out of order`,
    );
  });
  const base = {
    verified: worked.ledger.verifiedCharges,
    verdicts: worked.ledger.verdicts,
    offers: worked.ledger.offers,
    expected: worked.expected,
  };
  let replays = expectAll(worked, {
    ...base,
    name: "worked delivery",
    arrivals: stream,
    ordered: false,
  });
  // A complete second delivery of the whole stream changes nothing.
  replays += expectAll(worked, {
    ...base,
    name: "delivered twice",
    arrivals: [...stream, ...stream],
    ordered: true,
  });
  for (const variation of worked.cases) {
    const one = variationOf(worked, stream, variation, check, protocol);
    replays += expectAll(worked, one);
    replays += expectAll(worked, deliveredTwice(one));
  }
  return { variations: worked.cases.length, replays };
}
