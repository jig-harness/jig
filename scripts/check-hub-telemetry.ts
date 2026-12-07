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
//      emission through the observability port, resolving the final name
//      in source order, so a later spread that may define `name` counts
//      against an earlier one. An emission whose event value is not an
//      object literal must trace to one, or forward through a channel the
//      inventory recognizes — the port's own members, a `HubEvent`-typed
//      parameter, the telemetry message channel — and anything else is
//      refused. A runtime family (`WEBHOOK_OUTCOME_EVENTS` for
//      `hub.webhook.${outcome}`) exempts a template only where its
//      expressions are bound to the closed set's own type, so a
//      same-shaped template naming an unrelated value is refused. An
//      event that names itself any other way — an identifier, a call, an
//      unbound template — cannot pass without a schema declaration;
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

/** Every node in a parsed tree, depth-first, with its ancestors (root
 * first, the node itself excluded). */
function* treeNodes(
  node: unknown,
  ancestors: readonly AstNode[] = [],
): Generator<{ node: AstNode; ancestors: readonly AstNode[] }> {
  if (Array.isArray(node)) {
    for (const child of node) yield* treeNodes(child, ancestors);
    return;
  }
  if (!isNode(node)) return;
  yield { node, ancestors };
  const below = [...ancestors, node];
  for (const [key, value] of Object.entries(node))
    if (key !== "parent" && key !== "type") yield* treeNodes(value, below);
}

/** Whether a property's key reads as `name`. */
function keyIsName(key: AstNode): boolean {
  return (
    (key.type === "Identifier" && key.name === "name") ||
    (key.type === "Literal" && key.value === "name")
  );
}

/**
 * The static text a `name:` value carries: a string literal of either
 * quote style, or a template literal. An expression of any other shape —
 * an identifier, a member access, a call — reads as null: no static
 * inventory can see what it names.
 */
function staticName(
  value: AstNode,
  source: string,
): { kind: "literal" | "template"; text: string } | null {
  if (value.type === "Literal" && typeof value.value === "string")
    return { kind: "literal", text: value.value };
  if (value.type !== "TemplateLiteral") return null;
  const expressions = value.expressions as AstNode[];
  if (expressions.length === 0)
    return {
      kind: "literal",
      text: cookedOf((value.quasis as AstNode[])[0]),
    };
  return { kind: "template", text: templateText(value, source) };
}

/** A template element's cooked text. */
function cookedOf(quasi: AstNode | undefined): string {
  return String((quasi?.value as { cooked?: string })?.cooked ?? "");
}

/** A template literal's source text, its expressions held in `${…}`. */
function templateText(value: AstNode, source: string): string {
  const quasis = value.quasis as AstNode[];
  const expressions = value.expressions as AstNode[];
  let text = "";
  for (let at = 0; at < expressions.length; at++) {
    const expression = expressions[at];
    if (expression === undefined) break;
    text += cookedOf(quasis[at]);
    text += `\${${source.slice(expression.start, expression.end)}}`;
  }
  return text + cookedOf(quasis[expressions.length]);
}

/** The interpolated expressions of a template value. */
function templateExpressions(value: AstNode): readonly AstNode[] {
  return ((value.expressions as AstNode[] | undefined) ?? []).filter(isNode);
}

/**
 * The runtime-built event-name families: a template the source writes,
 * with the closed set of names it can build and the type that holds the
 * closed set. The family exempts a template only where each interpolated
 * expression is bound to that type — a parameter of the enclosing
 * function, or a constant of it — so a same-shaped template naming an
 * unrelated value is refused rather than exempted.
 */
const RUNTIME_FAMILIES: readonly {
  readonly template: string;
  readonly names: readonly string[];
  readonly setType: string;
}[] = [
  {
    template: `hub.webhook.\${outcome}`,
    names: WEBHOOK_OUTCOME_EVENTS,
    setType: "Outcomes",
  },
];

/**
 * The forwarding channels an emission may pass an untraced event through,
 * each recognized structurally, never by name: the observability port's
 * own members (an object literal implementing all four forwards its
 * `event` parameter), a parameter typed as the event itself, and the
 * telemetry message channel's payload. An emission whose argument is none
 * of these is refused.
 */
const PORT_MEMBERS = ["event", "metric", "span", "defect"] as const;
const EVENT_PARAMETER_TYPE = "HubEvent";
const MESSAGE_TYPE = "TelemetryMessage";
const MESSAGE_MEMBER = "payload";

/** The 1-based line of an offset in the source. */
function lineAt(source: string, at: number): number {
  return source.slice(0, at).split("\n").length;
}

/** The properties an object literal names, whatever their kind. */
function propertiesOf(object: AstNode): readonly AstNode[] {
  return ((object.properties as AstNode[] | undefined) ?? []).filter(isNode);
}

/** The string key a non-computed property names, null when it names none. */
function propertyKey(property: AstNode): string | null {
  if (property.type !== "Property" || property.computed) return null;
  const key = isNode(property.key) ? property.key : null;
  if (key === null) return null;
  if (key.type === "Identifier") return String(key.name);
  return key.type === "Literal" && typeof key.value === "string"
    ? key.value
    : null;
}

/** The non-computed string keys an object literal names, in source order. */
function nonComputedKeys(object: AstNode): readonly string[] {
  const keys: string[] = [];
  for (const property of propertiesOf(object)) {
    const key = propertyKey(property);
    if (key !== null) keys.push(key);
  }
  return keys;
}

/**
 * An object literal the event's own mandatory keys shape — `name`, `at`,
 * `fields` — is a construction of a hub event: its name the inventory must
 * read or refuse. A literal carrying a `kind` key is a telemetry record
 * (the export type's own discriminator; an event has no `kind`), built
 * downstream of the port from an event the inventory already read.
 */
function isEventConstruction(object: AstNode): boolean {
  const keys = new Set(nonComputedKeys(object));
  if (keys.has("kind")) return false;
  return keys.has("name") && keys.has("at") && keys.has("fields");
}

/** The expression inside any parentheses written around it. */
function unwrap(expression: AstNode): AstNode {
  let current = expression;
  while (
    current.type === "ParenthesizedExpression" &&
    isNode(current.expression)
  )
    current = current.expression;
  return current;
}

/** The name a resolution carries, or null when it does not settle on one. */
type NameResolution =
  | {
      readonly kind: "literal" | "template";
      readonly text: string;
      readonly value: AstNode;
    }
  | { readonly kind: "unreadable" }
  | { readonly kind: "none" };

function sameName(one: NameResolution, other: NameResolution): boolean {
  return (
    one.kind !== "unreadable" &&
    one.kind !== "none" &&
    one.kind === other.kind &&
    one.text === (other as { text?: string }).text
  );
}

/**
 * Whether a spread's argument can set `name`, and the name it sets when
 * the inventory can read it: an object literal names itself, a conditional
 * names what both its branches agree on, and anything else an
 * identifier, a call, a member access — reads as unreadable.
 */
function spreadName(argument: AstNode, source: string): NameResolution | null {
  const expression = unwrap(argument);
  if (expression.type === "ObjectExpression")
    return literalSpreadName(expression, source);
  if (expression.type === "ConditionalExpression")
    return conditionalSpreadName(expression, source);
  return { kind: "unreadable" };
}

/** The name a spread of an object literal sets, null when it sets none. */
function literalSpreadName(
  literal: AstNode,
  source: string,
): NameResolution | null {
  const resolution = finalName(literal, source);
  return resolution.kind === "none" ? null : resolution;
}

/**
 * The name a spread of a conditional sets: what both its branches agree
 * on, null when neither can set `name`, `unreadable` when they disagree
 * or either cannot be read.
 */
function conditionalSpreadName(
  expression: AstNode,
  source: string,
): NameResolution | null {
  const whenTrue = isNode(expression.consequent)
    ? spreadName(expression.consequent, source)
    : null;
  const whenFalse = isNode(expression.alternate)
    ? spreadName(expression.alternate, source)
    : null;
  if (whenTrue === null && whenFalse === null) return null;
  if (whenTrue !== null && whenFalse !== null && sameName(whenTrue, whenFalse))
    return whenTrue;
  return { kind: "unreadable" };
}

/**
 * The final `name` an object literal carries. Properties resolve in
 * source order — the last `name` property wins — and a spread that may
 * define `name` overwrites whatever came before it: with what it names
 * when the inventory can read that, `unreadable` when it cannot.
 */
function finalName(object: AstNode, source: string): NameResolution {
  let current: NameResolution = { kind: "none" };
  for (const property of propertiesOf(object)) {
    const set =
      spreadResolution(property, source) ?? nameResolution(property, source);
    if (set !== null) current = set;
  }
  return current;
}

/** The name a spread property sets, null when it cannot set `name`. */
function spreadResolution(
  property: AstNode,
  source: string,
): NameResolution | null {
  if (property.type !== "SpreadElement") return null;
  const argument = isNode(property.argument) ? property.argument : null;
  return argument === null ? null : spreadName(argument, source);
}

/** The name a `name:` property sets, null when the property names no
 * `name` or its value is not a node. */
function nameResolution(
  property: AstNode,
  source: string,
): NameResolution | null {
  const key =
    property.type === "Property" && !property.computed && isNode(property.key)
      ? property.key
      : null;
  if (key === null || !keyIsName(key) || !isNode(property.value)) return null;
  const read = staticName(unwrap(property.value), source);
  return read === null
    ? { kind: "unreadable" }
    : { kind: read.kind, text: read.text, value: property.value };
}

/** A variable declarator the inventory can name: what it binds, if a
 * literal, and its type annotation's source text. */
interface Declarator {
  readonly name: string;
  readonly init: AstNode | null;
  readonly annotation: string | null;
}

/** The source text of a binding's type annotation, null when it has none. */
function annotationOf(binding: AstNode, source: string): string | null {
  const annotation = binding.typeAnnotation as AstNode | null | undefined;
  if (!isNode(annotation)) return null;
  return source.slice(annotation.start, annotation.end);
}

/** Every declarator a parsed program binds, whatever its scope. */
function declaratorsOf(root: unknown, source: string): readonly Declarator[] {
  const found: Declarator[] = [];
  for (const { node } of treeNodes(root)) {
    if (node.type !== "VariableDeclarator" || !isNode(node.id)) continue;
    if (node.id.type !== "Identifier") continue;
    found.push({
      name: String(node.id.name),
      init: isNode(node.init) ? node.init : null,
      annotation: annotationOf(node.id, source),
    });
  }
  return found;
}

/** The enclosing functions of a node, nearest first. */
function enclosingFunctions(ancestors: readonly AstNode[]): readonly AstNode[] {
  const found: AstNode[] = [];
  for (let at = ancestors.length - 1; at >= 0; at--) {
    const node = ancestors[at];
    if (node === undefined) continue;
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    )
      found.push(node);
  }
  return found;
}

/** A function's parameters, as identifier nodes. */
function parameters(fn: AstNode): readonly AstNode[] {
  return ((fn.params as AstNode[] | undefined) ?? []).filter(
    (parameter) => isNode(parameter) && parameter.type === "Identifier",
  );
}

/**
 * The nearest enclosing function's parameter of this name — the binding a
 * template's expression resolves to — with its type annotation's source
 * text, or null when no enclosing function takes that parameter.
 */
function nearestParameter(
  name: string,
  ancestors: readonly AstNode[],
  source: string,
): { readonly annotation: string | null } | null {
  for (const fn of enclosingFunctions(ancestors))
    for (const parameter of parameters(fn))
      if (String(parameter.name) === name)
        return { annotation: annotationOf(parameter, source) };
  return null;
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
  return annotation !== null && annotation.includes(declared);
}

/**
 * Whether the node sits inside an `event` member of an object literal
 * implementing the observability port's members: the port itself
 * forwarding the event it is handed.
 */
function insidePortForward(ancestors: readonly AstNode[]): boolean {
  const member = portEventMember(ancestors);
  if (member === null) return false;
  const keys = new Set(nonComputedKeys(member));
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
 * set's own type, or — when no enclosing function takes that name — a
 * constant every binding of which in the file carries that annotation.
 */
function boundToClosedSet(
  name: string,
  setType: string,
  ancestors: readonly AstNode[],
  declarators: readonly Declarator[],
  source: string,
): boolean {
  const annotation = `: ${setType}`;
  const parameter = nearestParameter(name, ancestors, source);
  if (parameter !== null) return parameter.annotation === annotation;
  const bound = declarators.filter((one) => one.name === name);
  return (
    bound.length > 0 && bound.every((one) => one.annotation === annotation)
  );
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
  const declarators = declaratorsOf(parsed.program, source);
  for (const { node, ancestors } of treeNodes(parsed.program)) {
    if (node.type === "ObjectExpression")
      inventoryLiteral(
        node,
        ancestors,
        source,
        rel,
        declarators,
        names,
        refusals,
      );
    else if (node.type === "CallExpression")
      checkEmission(node, ancestors, source, rel, declarators, names, refusals);
  }
}

/** Reads one object literal's name: an event construction's name the
 * inventory must read or refuse, and any other literal's statically
 * written hub event name, declared in the schema check's caller. */
function inventoryLiteral(
  object: AstNode,
  ancestors: readonly AstNode[],
  source: string,
  rel: string,
  declarators: readonly Declarator[],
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
  if (!resolution.text.startsWith("hub.")) return;
  if (resolution.kind === "literal") {
    names.set(resolution.text, rel);
    return;
  }
  inventoryTemplate(
    resolution,
    ancestors,
    source,
    declarators,
    names,
    rel,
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
  declarators: readonly Declarator[],
  names: Map<string, string>,
  rel: string,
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
        family.setType,
        ancestors,
        declarators,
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
 * reads, or trace to one through a constant, or forward through a
 * recognized channel — anything else is refused.
 */
function checkEmission(
  node: AstNode,
  ancestors: readonly AstNode[],
  source: string,
  rel: string,
  declarators: readonly Declarator[],
  names: Map<string, string>,
  refusals: string[],
): void {
  if (!callsEvent(node)) return;
  const emitted = eventArgument(node);
  if (emitted === null) return;
  const site: EmissionSite = {
    rel,
    at: lineAt(source, node.start),
    source,
    ancestors,
    declarators,
    names,
    refusals,
  };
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
  readonly ancestors: readonly AstNode[];
  readonly declarators: readonly Declarator[];
  readonly names: Map<string, string>;
  readonly refusals: string[];
}

/** Why an emission the inventory cannot trace is refused. */
const UNTRACEABLE =
  "an event emission this check cannot trace to a literal construction; " +
  "emit an object literal, or forward through a typed HubEvent parameter " +
  "or the port itself";

/** Whether a call expression reads as the observability port's `event`. */
function callsEvent(node: AstNode): boolean {
  const callee = isNode(node.callee) ? node.callee : null;
  if (callee === null || callee.type !== "MemberExpression" || callee.computed)
    return false;
  const property = isNode(callee.property) ? callee.property : null;
  return (
    property !== null &&
    property.type === "Identifier" &&
    property.name === "event"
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
 * An identifier an emission passes: every constant this file binds it to
 * must be a literal the inventory reads, and failing that a parameter of
 * an enclosing function — a forwarded event, when a typed one or the
 * port itself receives it.
 */
function identifierArgument(emitted: AstNode, site: EmissionSite): void {
  const traced = site.declarators.filter(
    (one) => one.name === String(emitted.name),
  );
  if (traced.length > 0) {
    tracedLiterals(traced, site);
    return;
  }
  const parameter = nearestParameter(
    String(emitted.name),
    site.ancestors,
    site.source,
  );
  // A typed event parameter, or the port's own `event` member, forwards
  // an event constructed elsewhere: the inventory walk read that
  // construction's name.
  if (
    parameter?.annotation === `: ${EVENT_PARAMETER_TYPE}` ||
    (parameter !== null && insidePortForward(site.ancestors))
  )
    return;
  refuseEmission(site, UNTRACEABLE);
}

/** The literals an emission's constant binds: each must name itself. */
function tracedLiterals(
  traced: readonly Declarator[],
  site: EmissionSite,
): void {
  for (const one of traced) {
    if (one.init === null || one.init.type !== "ObjectExpression") {
      refuseEmission(site, UNTRACEABLE);
      return;
    }
    // A construction's name is the inventory walk's to read or refuse.
    if (isEventConstruction(one.init)) continue;
    if (
      !readEmissionLiteral(one.init, {
        ...site,
        at: lineAt(site.source, one.init.start),
      })
    )
      return;
  }
}

/**
 * A member an emission passes: the telemetry message channel forwards
 * its payload; any other member is refused.
 */
function memberArgument(emitted: AstNode, site: EmissionSite): void {
  if (
    emitted.type === "MemberExpression" &&
    !emitted.computed &&
    isNode(emitted.object) &&
    emitted.object.type === "Identifier" &&
    isNode(emitted.property) &&
    emitted.property.type === "Identifier" &&
    emitted.property.name === MESSAGE_MEMBER &&
    messageChannel(String(emitted.object.name), site)
  )
    return;
  refuseEmission(site, UNTRACEABLE);
}

/**
 * Whether the telemetry message channel carries this emission: a
 * parameter of an enclosing function typed as the message, named at the
 * parameter or by the handler's own declared type.
 */
function messageChannel(name: string, site: EmissionSite): boolean {
  const parameter = nearestParameter(name, site.ancestors, site.source);
  if (parameter?.annotation === `: ${MESSAGE_TYPE}`) return true;
  return declaredMessageParameter(name, site.ancestors, site.source);
}

/**
 * Reads the object literal an emission passes: its final name must
 * resolve, and a hub event name it carries statically or through a
 * bound runtime family is registered. Returns whether the emission
 * stands.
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
  if (!resolution.text.startsWith("hub.")) return true;
  if (resolution.kind === "literal") {
    site.names.set(resolution.text, site.rel);
    return true;
  }
  inventoryTemplate(
    resolution,
    site.ancestors,
    site.source,
    site.declarators,
    site.names,
    site.rel,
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
