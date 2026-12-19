/**
 * What the test-only skeleton must refuse: a signature sent to a listener
 * that does not serve it, a request its codec refuses, the same table
 * mounted in production mode, the deferred and retired signatures in either
 * mode, and a capability the skeleton does not really have.
 */
import type {
  Peer,
  Wire,
} from "../../../packages/protocol/src/contract/binding-runtime.ts";
import { type Coverage, rowKey } from "./coverage.ts";
import { isRecord } from "../../../lib/record.ts";
import {
  buildSkeleton,
  CONTEXT,
  hubUnits,
  type Rig,
  type Unit,
  unitWire,
  writeWire,
} from "./exercise.ts";
import { cutoverHub, fixtureFor, mountFixtures, sampleOf } from "./fixtures.ts";
import type { Response, Skeleton } from "./skeleton.ts";
import {
  type Endpoint,
  hubEndpoints,
  LISTENERS,
  methodAndPath,
  type Signature,
  wireLocator,
} from "./signatures.ts";
import type { Tally } from "./tally.ts";

const codeOf = (r: Response): string =>
  isRecord(r.reply) && isRecord(r.reply.payload)
    ? String(r.reply.payload.code)
    : "";

function expectRefusal(
  r: Response,
  status: number,
  code: string,
): string | undefined {
  return r.status === status && codeOf(r) === code
    ? undefined
    : `answered ${r.status} ${codeOf(r) || r.body.slice(0, 60)}, expected ${status} ${code}`;
}

/** The locators a signature serves on a Hub listener. */
function servedBy(s: Signature): Set<string> {
  return new Set(
    hubEndpoints(s)
      .filter((e) => e.direction !== "hub-to-client")
      .map((e) =>
        wireLocator({
          listener: e.listener,
          ...methodAndPath(e.route),
          ...(e.mcpTool ? { mcpTool: e.mcpTool } : {}),
        }),
      ),
  );
}

/** A request identity: the locator it is sent to and the message kind it dispatches. */
const requestKey = (s: Signature, locator: string): string =>
  `${locator}\0${s.routeName}`;

/** The request identities cutover Hub signatures serve, so a probe is skipped only for the same request. */
function servedRequests(signatures: readonly Signature[]): Set<string> {
  const out = new Set<string>();
  for (const s of signatures)
    for (const locator of servedBy(s)) out.add(requestKey(s, locator));
  return out;
}

const probe = (e: Endpoint, listener: string): Wire => ({
  ...methodAndPath(e.route),
  listener,
  direction: e.direction,
  body: "",
  ...(e.mcpTool ? { mcpTool: e.mcpTool } : {}),
});

/** A valid request for `s` on endpoint `e`, addressed to another listener. */
function probeWire(
  rig: Rig,
  s: Signature,
  e: Endpoint,
  listener: string,
): Wire | string {
  const prepared = writeWire(rig, s, e);
  if (typeof prepared !== "string") return { ...prepared.wire, listener };
  if (s.requestKind === undefined) return probe(e, listener);
  const message = sampleOf(rig.samples, s.requestSchemaRef);
  if (message === undefined)
    return `no sample of ${s.requestSchemaRef ?? "its request"}`;
  return { ...probe(e, listener), body: JSON.stringify(message) };
}

/** A request of each signature, paired with every Hub listener that does not serve it. */
function unservedProbes(
  rig: Rig,
): { label: string; listener: string; wire?: Wire; issue?: string }[] {
  const probes: {
    label: string;
    listener: string;
    wire?: Wire;
    issue?: string;
  }[] = [];
  for (const s of rig.signatures) {
    const mine = servedBy(s);
    for (const e of s.endpoints.filter((x) => x.direction !== "hub-to-client"))
      for (const listener of LISTENERS.filter((l) => l !== e.listener)) {
        const probeSet = probe(e, listener);
        if (mine.has(wireLocator(probeSet))) continue;
        const wire = probeWire(rig, s, e, listener);
        probes.push(
          typeof wire === "string"
            ? { label: s.label, listener, issue: wire }
            : { label: s.label, listener, wire },
        );
      }
  }
  return probes;
}

/** Every signature's valid request sent to each Hub listener that does not serve it is refused `not-found`. */
export function exerciseUnserved(
  rig: Rig,
  skeleton: Skeleton,
  tally: Tally,
): void {
  for (const { label, listener, wire, issue: why } of unservedProbes(rig)) {
    if (wire === undefined) {
      tally.fail(`${label}: cannot prepare a request for ${listener}: ${why}`);
      continue;
    }
    const issue = expectRefusal(
      skeleton.handle(wire, CONTEXT),
      404,
      "not-found",
    );
    if (issue)
      tally.fail(`${label}: sent to ${listener} as ${wire.path}: ${issue}`);
    else tally.add("unservedRefused");
  }
}

interface Coded {
  readonly op: string;
  readonly what: string;
  readonly status: number;
  readonly code: string;
  readonly tamper: (wire: Wire) => Wire;
  readonly peer?: Peer;
}

const withBody = (wire: Wire, body: string): Wire => ({ ...wire, body });
const asObject = (wire: Wire): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(wire.body);
  return isRecord(parsed) ? parsed : {};
};

const CODED: readonly Coded[] = [
  {
    op: "OP-ID-01",
    what: "a body that is not JSON",
    status: 400,
    code: "invalid-request",
    tamper: (w) => withBody(w, "{"),
  },
  {
    op: "OP-ID-01",
    what: "a request without its fields",
    status: 400,
    code: "invalid-request",
    tamper: (w) => withBody(w, JSON.stringify({ kind: "epoch.fetch", v: 1 })),
  },
  {
    op: "OP-ID-01",
    what: "a message version the route lacks",
    status: 426,
    code: "version-incompatible",
    tamper: (w) => withBody(w, JSON.stringify({ ...asObject(w), v: 2 })),
  },
  {
    op: "OP-ID-01",
    what: "a kind the route does not carry",
    status: 404,
    code: "not-found",
    tamper: (w) => withBody(w, JSON.stringify({ kind: "no.such.kind", v: 1 })),
  },
  {
    op: "OP-VIEW-02",
    what: "a viewer without the capability",
    status: 403,
    code: "outside-scope",
    tamper: (w) => w,
    peer: { versions: [1] },
  },
];

/** A request the codec refuses answers with the binding runtime's own code and its catalog status. */
export function exerciseCoded(
  rig: Rig,
  skeleton: Skeleton,
  tally: Tally,
): void {
  for (const c of CODED) {
    const s = rig.signatures.find((x) => x.opId === c.op && !x.suboperation);
    const e = s ? hubEndpoints(s)[0] : undefined;
    const prepared = s && e ? writeWire(rig, s, e) : undefined;
    if (typeof prepared !== "object") {
      tally.fail(
        `${c.op}: cannot prepare a request for ${c.what}: ${prepared ?? "no such signature or Hub endpoint"}`,
      );
      continue;
    }
    const response = skeleton.handle(c.tamper(prepared.wire), {
      ...CONTEXT,
      peer: c.peer ?? CONTEXT.peer,
    });
    const issue = expectRefusal(response, c.status, c.code);
    if (issue) tally.fail(`${c.op}: ${c.what}: ${issue}`);
    else tally.add("codedRefused");
  }
}

/** A unit's request, or its delivery, in production mode: refused, never answered. */
function refusedInProduction(
  rig: Rig,
  skeleton: Skeleton,
  u: Unit,
  tally: Tally,
): void {
  const wire = unitWire(rig, u);
  if (typeof wire === "string") {
    tally.fail(`${u.id}: ${wire}`);
    return;
  }
  const issue =
    wire === undefined
      ? deliveryIssue(skeleton, u)
      : expectRefusal(skeleton.handle(wire, CONTEXT), 404, "not-found");
  if (issue) tally.fail(`${u.id}: in production mode ${issue}`);
  else tally.add("productionRefused");
}

function deliveryIssue(skeleton: Skeleton, u: Unit): string | undefined {
  const sent = skeleton.deliver(u.signature.key, u.endpoint, CONTEXT);
  if (sent.ok) return "a delivery was written";
  return sent.code === "not-found"
    ? undefined
    : `the delivery was refused ${sent.code}: ${sent.reason}`;
}

/** The same table mounted in production mode serves no success and advertises nothing. */
export function exerciseProduction(rig: Rig, tally: Tally): void {
  const skeleton = buildSkeleton(rig, "production");
  for (const { signature, mounting } of mountFixtures(
    skeleton,
    rig.signatures,
    rig.samples,
  ))
    if (mounting.status !== "skipped")
      tally.fail(
        `${signature.label}: a fixture handler was ${mounting.status} in production mode`,
      );
  const advertised = skeleton.advertised();
  if (advertised.length > 0)
    tally.fail(`production mode advertises ${advertised.join(", ")}`);
  for (const u of hubUnits(rig.signatures))
    refusedInProduction(rig, skeleton, u, tally);
}

/** The signatures a Hub never serves at cutover. */
const absent = (signatures: readonly Signature[]): Signature[] => {
  const served = new Set(cutoverHub(signatures));
  return signatures.filter((s) => !served.has(s));
};

/** Whether a request to one route answers `not-found`; the issue when it does not. */
function notFound(skeleton: Skeleton, wire: Wire): string | undefined {
  return expectRefusal(skeleton.handle(wire, CONTEXT), 404, "not-found");
}

function absentDelivery(
  skeleton: Skeleton,
  s: Signature,
  e: Endpoint,
  mode: string,
  tally: Tally,
): void {
  const sent = skeleton.deliver(s.key, e, CONTEXT);
  if (sent.ok) {
    tally.fail(
      `${s.label}: ${mode} mode: a delivery was written on ${e.listener}`,
    );
    return;
  }
  if (sent.code !== "not-found") {
    tally.fail(
      `${s.label}: ${mode} mode: the delivery was refused ${sent.code}: ${sent.reason}`,
    );
    return;
  }
  tally.add("absentRefused");
}

/** The request an absent signature would receive: its kind, or its recorded sample. */
function absentWire(rig: Rig, s: Signature, e: Endpoint): Wire | string {
  const wire = probe(e, e.listener);
  if (s.requestSchemaRef !== undefined) {
    const message = sampleOf(rig.samples, s.requestSchemaRef);
    if (message === undefined) return `no sample of ${s.requestSchemaRef}`;
    return { ...wire, body: JSON.stringify(message) };
  }
  return {
    ...wire,
    body: JSON.stringify({ kind: s.requestKind ?? s.routeName }),
  };
}

function absentRequest(
  rig: Rig,
  skeleton: Skeleton,
  s: Signature,
  e: Endpoint,
  mode: string,
  here: ReadonlySet<string>,
  tally: Tally,
): void {
  const locator = wireLocator(probe(e, e.listener));
  if (here.has(requestKey(s, locator))) return;
  const wire = absentWire(rig, s, e);
  if (typeof wire === "string") {
    tally.fail(
      `${s.label}: ${mode} mode: cannot prepare an absent request: ${wire}`,
    );
    return;
  }
  const issue = notFound(skeleton, wire);
  if (issue) tally.fail(`${s.label}: ${mode} mode: ${issue}`);
  else tally.add("absentRefused");
}

/** One absent signature in one mode: its mount is refused, it is not advertised and its routes answer `not-found`. */
function absentSignature(
  rig: Rig,
  skeleton: Skeleton,
  s: Signature,
  mode: string,
  tally: Tally,
): void {
  const mounting = skeleton.mount(s.key, fixtureFor(s, rig.samples));
  if (mounting.status !== "refused")
    tally.fail(
      `${s.label}: mounting it was ${mounting.status} in ${mode} mode, not refused`,
    );
  else tally.add("mountRefused");
  if (skeleton.advertised().includes(s.label))
    tally.fail(`${s.label}: advertised in ${mode} mode`);
  const here = servedRequests(cutoverHub(rig.signatures));
  for (const e of hubEndpoints(s)) {
    if (e.direction === "hub-to-client")
      absentDelivery(skeleton, s, e, mode, tally);
    else absentRequest(rig, skeleton, s, e, mode, here, tally);
  }
}

function legacyRefused(
  rig: Rig,
  skeleton: Skeleton,
  mode: string,
  tally: Tally,
): void {
  for (const legacy of rig.legacyRoutes) {
    const wire = {
      ...methodAndPath(legacy.route),
      listener: legacy.listener,
      direction: "client-to-hub",
      body: "{}",
    };
    const issue = notFound(skeleton, wire);
    if (issue) tally.fail(`${legacy.route}: ${mode} mode: ${issue}`);
    else tally.add("absentRefused");
  }
}

/** A deferred, retired or non-Hub signature is refused in either mode and its route answers `not-found`. */
export function exerciseAbsent(rig: Rig, tally: Tally): void {
  for (const mode of ["test", "production"] as const) {
    const skeleton = buildSkeleton(rig, mode);
    mountFixtures(skeleton, rig.signatures, rig.samples);
    for (const s of absent(rig.signatures))
      absentSignature(rig, skeleton, s, mode, tally);
    legacyRefused(rig, skeleton, mode, tally);
  }
}

/** A capability the map declares must be one the skeleton advertises, and the reverse. */
export function capabilityIssues(
  advertised: readonly string[],
  declared: readonly string[],
): string[] {
  return [
    ...declared
      .filter((label) => !advertised.includes(label))
      .map(
        (label) =>
          `${label}: false capability claim: declared, but no handler is mounted for it`,
      ),
    ...advertised
      .filter((label) => !declared.includes(label))
      .map((label) => `${label}: mounted, but the map does not declare it`),
  ];
}

/** The labels the map declares the Hub serves: its cutover Hub rows. */
export function declaredCapabilities(
  coverage: Coverage,
  signatures: readonly Signature[],
): string[] {
  const byKey = new Map(signatures.map((s) => [s.key, s.label]));
  return coverage.rows
    .filter((r) => r.boundary === "hub" && r.status === "cutover")
    .map((r) => byKey.get(rowKey(r.id, r.name)) ?? r.id)
    .sort((a, b) => a.localeCompare(b));
}
