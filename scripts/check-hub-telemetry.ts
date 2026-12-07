// Scope: the hub's telemetry registries (plugin/hub/telemetry/), through
// M11's reference checks (modules/M11-process-observability/reference):
//
//   1. the metric registry passes the no-dark-instruments check: every
//      declared metric names the source that wires it;
//   2. the event schema reads as M11's event-schema lint reads one, and
//      every event name the hub's source emits is declared in it. The
//      inventory parses the hub's TypeScript instead of matching text, and
//      fails closed: it reads the name at every event construction (an
//      object literal carrying the event's own mandatory keys — `name`,
//      `at`, `fields`; a telemetry record, which a `kind` key marks, is
//      built downstream of the port, not constructed) and at every
//      emission through the observability port, whichever way its `event`
//      member is spelled (`.event(...)` and a statically computed
//      `["event"](...)` are the same member). Properties resolve in
//      source order, so a later spread or computed key that may define
//      `name` counts against an earlier one, and a computed key the parser
//      cannot read statically is refused rather than skipped. An event is
//      recognised by its role, never by its spelling: a construction or an
//      emission through the port that builds its name at runtime must name a
//      registered family, so no textual prefix decides whether a name needs
//      a declaration. An emission's event value must be an object literal
//      written at the site, or forward through a channel the inventory can
//      prove unchanged: the port's own `event` member, the telemetry message
//      channel's payload, or a `HubEvent`-typed parameter of a function whose
//      own body preserves the event and whose every call site in the file
//      passes a value this rule accepts. A forwarding body that can write,
//      rebind, return or hand the event to a call this check cannot read does
//      not preserve it, so it is refused — a member access counts as written
//      whenever it stands in an assignment target, a destructuring pattern
//      included, not only as the direct left side of an assignment; a
//      computed member call this check cannot resolve, given an event-shaped
//      value, is refused too. A constant binding is not proof — it can be
//      written or escaped after its initializer — so it is refused. A runtime
//      family
//      (`WEBHOOK_OUTCOME_EVENTS` for `hub.webhook.${outcome}`) exempts a
//      template only where its expressions are bound to the closed set's
//      type as declared in the module that defines it — imported from there,
//      or written in that module itself — so a same-shaped template over an
//      unrelated type of the same name is refused. An event that names
//      itself any other way — an identifier, a call, an unbound template —
//      cannot pass without a schema declaration;
//   3. the cadence registry reads as M11's heartbeat classifier reads one,
//      and declares exactly the jobs the hub runs (JOB_NAMES).
//
// That the hub's runs emit every declared metric, and that the events they
// emit pass the lint, is the emission-coverage test's
// (plugin/hub/__tests__/telemetry-coverage.test.ts), which the test stage
// runs. Exit 1 when a check fails, 2 when an input cannot be read.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSync } from "oxc-parser";
import { cli } from "../lib/cli.ts";
import { walk } from "../lib/files.ts";
import { readYaml } from "../lib/workflows.ts";
import { main as checkEvents } from "../modules/M11-process-observability/reference/event-schema-lint/check-events.ts";
import {
  HeartbeatInputError,
  parseRegistry,
} from "../modules/M11-process-observability/reference/heartbeat/classify-heartbeat.ts";
import { main as checkMetrics } from "../modules/M11-process-observability/reference/no-dark-instruments/check-metrics-wired.ts";
import { JOB_NAMES } from "../plugin/hub/process/jobs.ts";
import { WEBHOOK_OUTCOME_EVENTS } from "../plugin/hub/core/webhooks.ts";
import { type AstNode, isNode } from "./check-throws.ts";
import {
  type ForwardingContext,
  type ForwardParameter,
  MAX_FORWARD_DEPTH,
  preservesParameter,
} from "../lib/forwarding-proof.ts";
import { isPortReceiver } from "../lib/port-receiver.ts";
import {
  annotationOf,
  finalName,
  isEventConstruction,
  memberKey,
  nearestParameter,
  propertyKey,
  staticKeys,
  templateExpressions,
  treeNodes,
  unwrap,
} from "../lib/hub-event-names.ts";

const TELEMETRY = "plugin/hub/telemetry";
const HUB = "plugin/hub";

/** The event types the schema declares, as M11's lint reads them. */
export function declaredEvents(schemaText: string): Set<string> {
  const declared = new Set<string>();
  for (const line of schemaText.split(/\r?\n/)) {
    const match = /^\s*-\s*type\s*:\s*([^\s#]+)/.exec(line);
    if (match?.[1] !== undefined) declared.add(match[1]);
  }
  return declared;
}

/**
 * The runtime-built event-name families: a template the source writes,
 * with the closed set of names it can build and the type that holds the
 * closed set, in the module that declares it. The family exempts a template
 * only where each interpolated expression is bound to that type — a
 * parameter of the enclosing function annotated with it, in a file that
 * imports it from, or is, the declaring module — so a same-shaped template
 * naming an unrelated type of the same name is refused rather than
 * exempted.
 */
const RUNTIME_FAMILIES: readonly {
  readonly template: string;
  readonly names: readonly string[];
  readonly setType: string;
  readonly setModule: string;
}[] = [
  {
    template: `hub.webhook.\${outcome}`,
    names: WEBHOOK_OUTCOME_EVENTS,
    setType: "Outcomes",
    setModule: "plugin/hub/core/webhooks.ts",
  },
];

/**
 * The forwarding channels an emission may pass an untraced event through,
 * each recognized structurally, never by name: the observability port's
 * own members (an object literal implementing all four forwards its
 * `event` parameter), a `HubEvent`-typed parameter whose callers in the
 * file all pass an inventoried event, and the telemetry message channel's
 * payload. An emission whose argument is none of these is refused.
 */
const PORT_MEMBERS = ["event", "metric", "span", "defect"] as const;
const EVENT_PARAMETER_TYPE = "HubEvent";
const MESSAGE_TYPE = "TelemetryMessage";
const MESSAGE_MEMBER = "payload";

/** The 1-based line of an offset in the source. */
function lineAt(source: string, at: number): number {
  return source.slice(0, at).split("\n").length;
}

/**
 * Whether an enclosing function's own declared type names this message
 * parameter: the telemetry channel's handler is contextually typed by
 * its declaration — a return type, a constant's annotation — rather than
 * at the parameter itself.
 */
function declaredMessageParameter(
  name: string,
  ancestors: readonly AstNode[],
  source: string,
): boolean {
  const declared = `${name}: ${MESSAGE_TYPE}`;
  return ancestors.some(
    (node) =>
      declaredReturnTypeNames(node, declared, source) ||
      declaredAnnotationNames(node, declared, source),
  );
}

/** Whether a function's declared return type names a message parameter. */
function declaredReturnTypeNames(
  node: AstNode,
  declared: string,
  source: string,
): boolean {
  if (node.type !== "FunctionDeclaration" && node.type !== "FunctionExpression")
    return false;
  const returnType = node.returnType as AstNode | null | undefined;
  return (
    isNode(returnType) &&
    source.slice(returnType.start, returnType.end).includes(declared)
  );
}

/** Whether a constant's declared type names a message parameter. */
function declaredAnnotationNames(
  node: AstNode,
  declared: string,
  source: string,
): boolean {
  if (node.type !== "VariableDeclarator" || !isNode(node.id)) return false;
  const annotation = annotationOf(node.id, source);
  return annotation?.includes(declared) ?? false;
}

/**
 * Whether the node sits inside an `event` member of an object literal
 * implementing the observability port's members: the port itself
 * forwarding the event it is handed.
 */
function insidePortForward(ancestors: readonly AstNode[]): boolean {
  const member = portEventMember(ancestors);
  if (member === null) return false;
  const keys = new Set(staticKeys(member));
  return PORT_MEMBERS.every((one) => keys.has(one));
}

/**
 * The object an `event`-keyed member of an object literal belongs to,
 * for the nearest such member a node sits inside; null when there is
 * none.
 */
function portEventMember(ancestors: readonly AstNode[]): AstNode | null {
  for (let at = ancestors.length - 1; at >= 0; at--) {
    const node = ancestors[at];
    if (node === undefined || propertyKey(node) !== "event") continue;
    const object = ancestors[at - 1];
    if (isNode(object) && object.type === "ObjectExpression") return object;
  }
  return null;
}

/**
 * Whether a template's expression is bound to a runtime family's closed
 * set: a parameter of an enclosing function annotated with the closed
 * set's own type, in a file that binds that type to the module declaring
 * it. The annotation's text alone is no proof — a same-named type in
 * another file is a different type — so the binding is checked too.
 */
function boundToClosedSet(
  name: string,
  family: {
    readonly setType: string;
    readonly setModule: string;
  },
  ancestors: readonly AstNode[],
  rel: string,
  imports: readonly ImportBinding[],
  source: string,
): boolean {
  const parameter = nearestParameter(name, ancestors, source);
  if (parameter === null) return false;
  if (parameter.annotation !== `: ${family.setType}`) return false;
  return bindsClosedSetModule(rel, family, imports);
}

/** One name a file imports, and the module specifier it comes from. */
interface ImportBinding {
  readonly name: string;
  readonly from: string;
}

/** Every name a parsed program imports, type-only imports included. */
function importsOf(root: unknown): readonly ImportBinding[] {
  const found: ImportBinding[] = [];
  for (const { node } of treeNodes(root)) {
    const from = importSource(node);
    if (from === null) continue;
    for (const specifier of (node.specifiers as AstNode[] | undefined) ?? []) {
      const name = importedName(specifier);
      if (name !== null) found.push({ name, from });
    }
  }
  return found;
}

/** The module an import declaration reads, null when the node is not an
 * import with a string specifier. */
function importSource(node: AstNode): string | null {
  if (node.type !== "ImportDeclaration" || !isNode(node.source)) return null;
  return typeof node.source.value === "string" ? node.source.value : null;
}

/** The local name an import specifier binds, null when it binds none this
 * inventory can name. */
function importedName(specifier: unknown): string | null {
  if (!isNode(specifier)) return null;
  const local = isNode(specifier.local) ? specifier.local : null;
  return local !== null && local.type === "Identifier"
    ? String(local.name)
    : null;
}

/**
 * Whether the file is the module declaring the closed set, or imports the
 * set's type from it: only that binding makes the annotation name this
 * repository's closed set.
 */
function bindsClosedSetModule(
  rel: string,
  family: { readonly setType: string; readonly setModule: string },
  imports: readonly ImportBinding[],
): boolean {
  if (rel === family.setModule) return true;
  return imports.some(
    (one) =>
      one.name === family.setType &&
      resolveModule(rel, one.from) === family.setModule,
  );
}

/** The repository-relative path a relative module specifier names, null
 * when the specifier is not relative. */
function resolveModule(fromRel: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const dir = fromRel.slice(0, fromRel.lastIndexOf("/"));
  const parts: string[] = [];
  for (const part of `${dir}/${specifier}`.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

/**
 * The event names the hub's source emits, with the file each is in, and
 * the emissions the inventory refuses: a name it cannot read statically.
 * A refusal fails the check rather than passing silently — an equivalent
 * event in a form the inventory does not read must not get through
 * without a schema declaration.
 */
export function emittedEventNames(root: string): {
  readonly names: Map<string, string>;
  readonly refusals: string[];
} {
  const names = new Map<string, string>();
  const refusals: string[] = [];
  for (const file of walk(join(root, HUB), [
    ".git",
    "node_modules",
    "__tests__",
    "vendor",
  ])) {
    if (file.endsWith(".ts"))
      inventoryFile(join(root, HUB, file), `${HUB}/${file}`, names, refusals);
  }
  return { names, refusals };
}

/** Reads one hub source file's event names into `names`, its refused
 * emissions into `refusals`. */
function inventoryFile(
  path: string,
  rel: string,
  names: Map<string, string>,
  refusals: string[],
): void {
  const source = readFileSync(path, "utf8");
  const parsed = parseSync(path, source, { sourceType: "module" });
  if (parsed.errors.length > 0) {
    refusals.push(
      `${rel} does not parse, so its event names cannot be inventoried: ` +
        `${parsed.errors[0]?.message ?? "an unreadable parse error"}`,
    );
    return;
  }
  const imports = importsOf(parsed.program);
  for (const { node, ancestors } of treeNodes(parsed.program)) {
    if (node.type === "ObjectExpression")
      inventoryLiteral(node, ancestors, source, rel, imports, names, refusals);
    else if (node.type === "CallExpression") {
      noteUnresolvedEmission(node, ancestors, source, rel, refusals);
      checkEmission(
        node,
        ancestors,
        source,
        rel,
        parsed.program,
        imports,
        names,
        refusals,
      );
    }
  }
}

/**
 * A call through a computed member whose key this check cannot resolve,
 * given an event-shaped argument, may be the port's `event` member under a
 * spelling the inventory cannot read. Refuse it rather than let the event
 * pass uninventoried: the member must be written `.event` or `["event"]`.
 */
function noteUnresolvedEmission(
  node: AstNode,
  ancestors: readonly AstNode[],
  source: string,
  rel: string,
  refusals: string[],
): void {
  const callee = isNode(node.callee) ? node.callee : null;
  if (callee === null || callee.type !== "MemberExpression") return;
  if (!callee.computed || memberKey(callee) !== null) return;
  const argument = (node.arguments as AstNode[])[1];
  if (!isNode(argument)) return;
  if (!eventShaped(unwrap(argument), ancestors, source)) return;
  refusals.push(
    `${rel}:${lineAt(source, node.start)} calls a computed member this ` +
      `check cannot resolve with an event value; write the member as ` +
      `\`.event\` or \`["event"]\` so the emission can be inventoried`,
  );
}

/** Whether a value could be an emitted hub event: an event construction, or
 * a parameter declared as the event type. */
function eventShaped(
  value: AstNode,
  ancestors: readonly AstNode[],
  source: string,
): boolean {
  if (value.type === "ObjectExpression" && isEventConstruction(value))
    return true;
  if (value.type !== "Identifier") return false;
  const parameter = nearestParameter(String(value.name), ancestors, source);
  return parameter?.annotation === `: ${EVENT_PARAMETER_TYPE}`;
}

/** Reads one object literal's name: an event construction's name the
 * inventory must read or refuse, and any other literal's statically
 * written hub event name, declared in the schema check's caller. */
function inventoryLiteral(
  object: AstNode,
  ancestors: readonly AstNode[],
  source: string,
  rel: string,
  imports: readonly ImportBinding[],
  names: Map<string, string>,
  refusals: string[],
): void {
  const construction = isEventConstruction(object);
  const resolution = finalName(object, source);
  if (resolution.kind === "none") return;
  const at = lineAt(source, object.start);
  if (resolution.kind === "unreadable") {
    if (construction)
      refusals.push(
        `${rel}:${at} constructs an event whose name is not a string or ` +
          `template literal; write the name statically, or register its ` +
          `runtime family`,
      );
    return;
  }
  // An event construction is a hub event by its shape, so its name is the
  // inventory's to read or refuse whatever it spells. Any other literal
  // carries one only when it is written in the hub namespace.
  if (!construction && !resolution.text.startsWith("hub.")) return;
  if (resolution.kind === "literal") {
    names.set(resolution.text, rel);
    return;
  }
  inventoryTemplate(
    resolution,
    ancestors,
    source,
    rel,
    imports,
    names,
    (message) => {
      refusals.push(`${rel}:${at} ${message}`);
    },
  );
}

/**
 * A template name: a registered runtime family whose expressions are
 * bound to the closed set registers its names, and any other template —
 * unregistered, or registered but built from an unbound value — is
 * refused. `refuse` receives the message without location; the caller
 * says where the site is.
 */
function inventoryTemplate(
  resolution: {
    readonly kind: "literal" | "template";
    readonly text: string;
    readonly value: AstNode;
  },
  ancestors: readonly AstNode[],
  source: string,
  rel: string,
  imports: readonly ImportBinding[],
  names: Map<string, string>,
  refuse: (message: string) => void,
): void {
  const family = RUNTIME_FAMILIES.find(
    (one) => one.template === resolution.text,
  );
  if (family === undefined) {
    refuse(
      `builds the event name ${resolution.text} at runtime, with no ` +
        `registered closed set of names`,
    );
    return;
  }
  const bound = templateExpressions(resolution.value).every(
    (expression) =>
      expression.type === "Identifier" &&
      boundToClosedSet(
        String(expression.name),
        family,
        ancestors,
        rel,
        imports,
        source,
      ),
  );
  if (!bound) {
    refuse(
      `builds the event name ${resolution.text} of a registered family ` +
        `from a value not bound to the closed set ${family.setType}; the ` +
        `family exempts only a template whose expressions carry that type`,
    );
    return;
  }
  for (const name of family.names) names.set(name, rel);
}

/**
 * The emission boundary: a call of the observability port's `event`. The
 * event argument must be an object literal whose final name the inventory
 * reads, or forward through a channel the inventory proves — anything
 * else is refused, and so is a call on a receiver this check cannot prove is
 * the port.
 */
function checkEmission(
  node: AstNode,
  ancestors: readonly AstNode[],
  source: string,
  rel: string,
  program: unknown,
  imports: readonly ImportBinding[],
  names: Map<string, string>,
  refusals: string[],
): void {
  const callee = isNode(node.callee) ? node.callee : null;
  if (callee === null || callee.type !== "MemberExpression") return;
  if (memberKey(callee) !== "event") return;
  const emitted = eventArgument(node);
  if (emitted === null) return;
  const site: EmissionSite = {
    rel,
    at: lineAt(source, node.start),
    source,
    program,
    imports,
    ancestors,
    names,
    refusals,
  };
  const receiver = isNode(callee.object) ? callee.object : null;
  if (receiver === null || !isPortReceiver(receiver, ancestors, site)) {
    refuseEmission(site, UNPROVEN_RECEIVER);
    return;
  }
  if (emitted.type === "ObjectExpression") {
    literalArgument(emitted, site);
    return;
  }
  if (emitted.type === "Identifier") {
    identifierArgument(emitted, site);
    return;
  }
  memberArgument(emitted, site);
}

/** What an emission check reads, and where it refuses. */
interface EmissionSite {
  readonly rel: string;
  readonly at: number;
  readonly source: string;
  readonly program: unknown;
  readonly imports: readonly ImportBinding[];
  readonly ancestors: readonly AstNode[];
  readonly names: Map<string, string>;
  readonly refusals: string[];
}

/** Why an emission the inventory cannot trace is refused. */
const UNTRACEABLE =
  "an event emission this check cannot trace to a literal construction; " +
  "emit an object literal, or forward through a HubEvent-typed parameter " +
  "whose callers in this file all emit one, or the port itself";

/** Why an emission forwarding a typed parameter is refused: the annotation
 * proves the type, not the value, and this file's callers are not all
 * inventoried. */
const FORWARD_UNPROVEN =
  "an event emission through a HubEvent-typed parameter whose callers this " +
  "check cannot inventory; emit an object literal at the call site, or keep " +
  "the forwarding function local with every caller passing an inventoried " +
  "event";

/** Why a forwarding body is refused: it can change or replace the event it
 * was handed. */
const FORWARD_MUTABLE =
  "an event emission through a forwarding body that can change or replace " +
  "the event it was handed; the body may only read the event's members, " +
  "spread it, or pass it unchanged to the port or a local function that " +
  "preserves it in turn";

/** Why an emission through a receiver the check cannot prove is the port is
 * refused: any other `event` member belongs to a function that may change the
 * event it is handed. */
const UNPROVEN_RECEIVER =
  "calls a member named `event` on a receiver this check cannot prove is the " +
  "observability port; its `event` member may change the event it is handed. " +
  "Prove the receiver: the ports struct's `observability` member, or a " +
  "parameter or constant typed as the port, or one a file-local function " +
  "declared to return it builds";

/** Whether a call expression calls the observability port's own `event`: a
 * member named `event` on a receiver proven to be the port
 * (lib/port-receiver.ts). */
function callsPortEvent(
  node: AstNode,
  ancestors: readonly AstNode[],
  program: unknown,
  source: string,
): boolean {
  const callee = isNode(node.callee) ? node.callee : null;
  if (callee === null || callee.type !== "MemberExpression") return false;
  if (memberKey(callee) !== "event") return false;
  const receiver = isNode(callee.object) ? callee.object : null;
  return (
    receiver !== null &&
    isPortReceiver(receiver, ancestors, { program, source })
  );
}

/** The event argument a call passes, null when it passes none. */
function eventArgument(node: AstNode): AstNode | null {
  const argument = (node.arguments as AstNode[])[1];
  return isNode(argument) ? unwrap(argument) : null;
}

/** Records an emission refusal at its site. */
function refuseEmission(site: EmissionSite, why: string): void {
  site.refusals.push(`${site.rel}:${site.at}: ${why}`);
}

/** An object literal an emission passes directly. */
function literalArgument(emitted: AstNode, site: EmissionSite): void {
  // A construction's name is the inventory walk's to read or refuse.
  if (isEventConstruction(emitted)) return;
  readEmissionLiteral(emitted, site);
}

/**
 * An identifier an emission passes: a parameter of an enclosing function
 * forwards an event, and only two channels prove what it forwards — the
 * port's own `event` member, which emits the value it was handed at a call
 * site this check reads, and a `HubEvent`-typed parameter whose every call
 * site in the file passes an inventoried event. A constant binding is
 * refused: its initializer says nothing about later writes or escapes.
 */
function identifierArgument(emitted: AstNode, site: EmissionSite): void {
  const parameter = nearestParameter(
    String(emitted.name),
    site.ancestors,
    site.source,
  );
  if (parameter === null) {
    refuseEmission(site, UNTRACEABLE);
    return;
  }
  const proof: ForwardingContext = {
    source: site.source,
    program: site.program,
    isEventCall: (node, ancestors) =>
      callsPortEvent(node, ancestors, site.program, site.source),
  };
  if (insidePortForward(site.ancestors)) {
    if (!preservesParameter(parameter, proof, 0))
      refuseEmission(site, FORWARD_MUTABLE);
    return;
  }
  if (parameter.annotation !== `: ${EVENT_PARAMETER_TYPE}`) {
    refuseEmission(site, UNTRACEABLE);
    return;
  }
  if (!preservesParameter(parameter, proof, 0)) {
    refuseEmission(site, FORWARD_MUTABLE);
    return;
  }
  if (!forwardedCallsInventoried(parameter, site, 0))
    refuseEmission(site, FORWARD_UNPROVEN);
}

/**
 * Whether every call site of a forwarding function in this file passes an
 * event value the inventory accepts at the parameter's position. A function
 * exported, aliased, passed as a value or called through a member has
 * callers this file cannot enumerate, so its forwarding proves nothing.
 */
function forwardedCallsInventoried(
  parameter: ForwardParameter,
  site: EmissionSite,
  depth: number,
): boolean {
  if (depth > MAX_FORWARD_DEPTH) return false;
  const binding = functionBinding(parameter.fn, site);
  if (binding === null) return false;
  const calls = localCallSites(binding, site);
  if (calls === null || calls.length === 0) return false;
  return calls.every((call) => {
    const argument = (call.node.arguments as AstNode[])[parameter.index];
    if (!isNode(argument)) return false;
    return inventoriedValue(unwrap(argument), call.ancestors, site, depth);
  });
}

/** An event value the inventory accepts: an object literal, the telemetry
 * message channel's payload, or another forwarding parameter that passes
 * every part of the same proof — its own body leaves the event unchanged,
 * and its callers in this file pass inventoried events in turn. */
function inventoriedValue(
  value: AstNode,
  ancestors: readonly AstNode[],
  site: EmissionSite,
  depth: number,
): boolean {
  if (value.type === "ObjectExpression")
    return finalName(value, site.source).kind !== "unreadable";
  if (value.type === "Identifier") {
    const parameter = nearestParameter(
      String(value.name),
      ancestors,
      site.source,
    );
    if (parameter === null) return false;
    if (parameter.annotation !== `: ${EVENT_PARAMETER_TYPE}`) return false;
    const proof: ForwardingContext = {
      source: site.source,
      program: site.program,
      isEventCall: (node, ancestors) =>
        callsPortEvent(node, ancestors, site.program, site.source),
    };
    return (
      preservesParameter(parameter, proof, depth) &&
      forwardedCallsInventoried(parameter, site, depth + 1)
    );
  }
  return isMessagePayload(value, ancestors, site);
}

/** The name a function is bound to in its file, and whether that binding is
 * exported; null for a function bound to nothing this file can name. */
interface FunctionBinding {
  readonly name: string;
  readonly exported: boolean;
}

function functionBinding(
  fn: AstNode,
  site: EmissionSite,
): FunctionBinding | null {
  for (const { node, ancestors } of treeNodes(site.program)) {
    const name = declaredFunctionName(node, fn);
    if (name === null) continue;
    return { name, exported: bindingIsExported(ancestors) };
  }
  return null;
}

/** The name a declarator or declaration binds this function to, null when
 * the node binds it to nothing. */
function declaredFunctionName(node: AstNode, fn: AstNode): string | null {
  if (node.type === "FunctionDeclaration")
    return node === fn && isNode(node.id) ? String(node.id.name) : null;
  if (node.type !== "VariableDeclarator" || node.init !== fn) return null;
  return isNode(node.id) && node.id.type === "Identifier"
    ? String(node.id.name)
    : null;
}

/** Whether a binding's own declaration is exported. An outer exported
 * function does not export the functions it declares. */
function bindingIsExported(ancestors: readonly AstNode[]): boolean {
  return ancestors
    .slice(-2)
    .some(
      (one) =>
        one.type === "ExportNamedDeclaration" ||
        one.type === "ExportDefaultDeclaration",
    );
}

/** A call of a file-local binding, with the ancestors it sits in. */
interface CallSite {
  readonly node: AstNode;
  readonly ancestors: readonly AstNode[];
}

/**
 * Every direct call of a file-local binding, null when the binding is
 * exported or referenced in any other way — as a value, an alias, a
 * member's receiver — so its callers cannot be enumerated from this file.
 */
function localCallSites(
  binding: FunctionBinding,
  site: EmissionSite,
): readonly CallSite[] | null {
  if (binding.exported) return null;
  const calls: CallSite[] = [];
  for (const { node, ancestors } of treeNodes(site.program)) {
    if (node.type !== "Identifier" || String(node.name) !== binding.name)
      continue;
    const kind = referenceKind(node, ancestors);
    if (kind === "declaration") continue;
    if (kind === "other") return null;
    const parent = ancestors[ancestors.length - 1];
    if (parent === undefined) return null;
    calls.push({ node: parent, ancestors });
  }
  return calls;
}

/** Whether an identifier names a binding's declaration, is a call's direct
 * callee, or is used some other way. */
function referenceKind(
  node: AstNode,
  ancestors: readonly AstNode[],
): "declaration" | "callee" | "other" {
  const parent = ancestors[ancestors.length - 1];
  if (parent === undefined) return "other";
  if (parent.type === "CallExpression")
    return parent.callee === node ? "callee" : "other";
  if (parent.type === "VariableDeclarator")
    return parent.id === node ? "declaration" : "other";
  if (
    parent.type === "FunctionDeclaration" ||
    parent.type === "FunctionExpression"
  )
    return parent.id === node ? "declaration" : "other";
  return "other";
}

/** A member an emission passes: the telemetry message channel forwards
 * its payload; any other member is refused. */
function memberArgument(emitted: AstNode, site: EmissionSite): void {
  if (isMessagePayload(emitted, site.ancestors, site)) return;
  refuseEmission(site, UNTRACEABLE);
}

/** Whether a member expression reads the telemetry message channel's
 * payload at this site. */
function isMessagePayload(
  value: AstNode,
  ancestors: readonly AstNode[],
  site: EmissionSite,
): boolean {
  if (value.type !== "MemberExpression" || value.computed) return false;
  if (!isNode(value.object) || value.object.type !== "Identifier") return false;
  const property = isNode(value.property) ? value.property : null;
  if (
    property === null ||
    property.type !== "Identifier" ||
    property.name !== MESSAGE_MEMBER
  )
    return false;
  return messageChannel(String(value.object.name), ancestors, site.source);
}

/**
 * Whether the telemetry message channel carries this emission: a
 * parameter of an enclosing function typed as the message, named at the
 * parameter or by the handler's own declared type.
 */
function messageChannel(
  name: string,
  ancestors: readonly AstNode[],
  source: string,
): boolean {
  const parameter = nearestParameter(name, ancestors, source);
  if (parameter?.annotation === `: ${MESSAGE_TYPE}`) return true;
  return declaredMessageParameter(name, ancestors, source);
}

/**
 * Reads the object literal an emission passes: its final name must
 * resolve, and it is registered — an emission through the port is a hub
 * event whatever its name spells, so no prefix decides whether the name
 * needs a declaration. A template is registered through its runtime
 * family or refused. Returns whether the emission stands.
 */
function readEmissionLiteral(object: AstNode, site: EmissionSite): boolean {
  const resolution = finalName(object, site.source);
  if (resolution.kind === "none" || resolution.kind === "unreadable") {
    refuseEmission(
      site,
      "an event emission whose name is not a string or template literal; " +
        "write the name at the emission, or register its runtime family",
    );
    return false;
  }
  if (resolution.kind === "literal") {
    site.names.set(resolution.text, site.rel);
    return true;
  }
  inventoryTemplate(
    resolution,
    site.ancestors,
    site.source,
    site.rel,
    site.imports,
    site.names,
    (message) => refuseEmission(site, message),
  );
  return true;
}

function eventsCheck(root: string): number {
  const schema = join(root, TELEMETRY, "event-schema.yaml");
  // An empty stream makes the lint read and check the schema alone.
  const scratch = mkdtempSync(join(tmpdir(), "hub-events-"));
  let parsed: number;
  try {
    const empty = join(scratch, "events.log");
    writeFileSync(empty, "");
    parsed = checkEvents([empty], { SCHEMA: schema });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (parsed !== 0) return parsed;
  const declared = declaredEvents(readFileSync(schema, "utf8"));
  const emitted = emittedEventNames(root);
  const missing = [...emitted.names].filter(([name]) => !declared.has(name));
  for (const [name, file] of missing)
    console.log(
      `${file}: emits ${name}, which ${TELEMETRY}/event-schema.yaml does not declare`,
    );
  for (const refusal of emitted.refusals) console.log(refusal);
  return missing.length === 0 && emitted.refusals.length === 0 ? 0 : 1;
}

function jobsCheck(root: string): number {
  const path = join(root, TELEMETRY, "scheduled-jobs.yaml");
  const file = readYaml(path);
  if ("error" in file) {
    console.error(file.error);
    return 2;
  }
  let ids: string[];
  try {
    ids = parseRegistry(file.doc, path).map((job) => job.id);
  } catch (error) {
    if (!(error instanceof HeartbeatInputError)) throw error;
    console.error(error.message);
    return 2;
  }
  const undeclared = JOB_NAMES.filter((job) => !ids.includes(job));
  const unrun = ids.filter((id) => !JOB_NAMES.includes(id));
  for (const job of undeclared)
    console.log(`${path}: the hub runs ${job}, which it does not declare`);
  for (const id of unrun)
    console.log(`${path}: declares ${id}, which the hub does not run`);
  return undeclared.length + unrun.length === 0 ? 0 : 1;
}

export function checkHubTelemetry(root = "."): number {
  try {
    const results = [
      checkMetrics([join(root, TELEMETRY, "metrics-registry.yaml")], {}),
      eventsCheck(root),
      jobsCheck(root),
    ];
    return Math.max(...results);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}
if (import.meta.main) cli(() => checkHubTelemetry(process.argv[2]));
