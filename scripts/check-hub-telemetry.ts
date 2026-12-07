// Scope: the hub's telemetry registries (plugin/hub/telemetry/), through
// M11's reference checks (modules/M11-process-observability/reference):
//
//   1. the metric registry passes the no-dark-instruments check: every
//      declared metric names the source that wires it;
//   2. the event schema reads as M11's event-schema lint reads one, and
//      every event name the hub's source emits is declared in it. The
//      inventory parses the hub's TypeScript instead of matching text, and
//      fails closed: a `name:` written as a string literal of either quote
//      style, or as a template from a registered runtime family
//      (`WEBHOOK_OUTCOME_EVENTS` for `hub.webhook.${outcome}`), is the
//      whole set of forms it reads, and an emission through the
//      observability port whose event literal names itself any other way
//      — an identifier, a call, a spread — is refused, so an equivalent
//      event cannot pass without a schema declaration;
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

/** Every node in a parsed tree, depth-first. */
function* treeNodes(node: unknown): Generator<AstNode> {
  if (Array.isArray(node)) {
    for (const child of node) yield* treeNodes(child);
    return;
  }
  if (!isNode(node)) return;
  yield node;
  for (const [key, value] of Object.entries(node))
    if (key !== "parent" && key !== "type") yield* treeNodes(value);
}

/** Whether a property's key reads as `name`. */
function keyIsName(key: AstNode): boolean {
  return (
    (key.type === "Identifier" && key.name === "name") ||
    (key.type === "Literal" && key.value === "name")
  );
}

/** The `name:` property of an object literal, or null when it has none. */
function nameProperty(object: AstNode): AstNode | null {
  for (const property of (object.properties as AstNode[]) ?? [])
    if (
      isNode(property) &&
      property.type === "Property" &&
      !property.computed &&
      isNode(property.key) &&
      keyIsName(property.key)
    )
      return property;
  return null;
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

/**
 * The runtime-built event-name families: a template the source writes,
 * with the closed set of names it can build. A template family this
 * table does not name fails the check.
 */
const RUNTIME_FAMILIES: readonly {
  readonly template: string;
  readonly names: readonly string[];
}[] = [{ template: `hub.webhook.\${outcome}`, names: WEBHOOK_OUTCOME_EVENTS }];

/** The 1-based line of an offset in the source. */
function lineAt(source: string, at: number): number {
  return source.slice(0, at).split("\n").length;
}

/**
 * The event names the hub's source emits, with the file each is in, and
 * the emissions the inventory refuses: a `name:` it cannot read
 * statically. A refusal fails the check rather than passing silently —
 * an equivalent event in a form the inventory does not read must not get
 * through without a schema declaration.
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
  for (const node of treeNodes(parsed.program)) {
    if (node.type === "Property")
      inventoryProperty(node, source, rel, names, refusals);
    else checkEmission(node, source, rel, refusals);
  }
}

/** Reads one `name:` property: a statically written hub event name (either
 * quote style) is declared in the schema check's caller, a template from
 * a registered runtime family names its closed set, and a template no
 * family covers is refused. */
function inventoryProperty(
  node: AstNode,
  source: string,
  rel: string,
  names: Map<string, string>,
  refusals: string[],
): void {
  if (node.computed || !isNode(node.key) || !keyIsName(node.key)) return;
  if (!isNode(node.value)) return;
  const staticValue = staticName(node.value, source);
  if (staticValue === null) return;
  if (staticValue.kind === "literal") {
    if (staticValue.text.startsWith("hub.")) names.set(staticValue.text, rel);
    return;
  }
  if (!staticValue.text.startsWith("hub.")) return;
  const family = RUNTIME_FAMILIES.find(
    (one) => one.template === staticValue.text,
  );
  if (family === undefined) {
    refusals.push(
      `${rel}:${lineAt(source, node.start)} builds the event name ` +
        `${staticValue.text} at runtime, with no registered closed set of names`,
    );
    return;
  }
  for (const name of family.names) names.set(name, rel);
}

/**
 * The emission boundary: a call of the observability port's `event` whose
 * event argument is an object literal. Every event name the hub emits
 * first passes through one of these — a variable argument only forwards
 * a name a literal site built, or a family's — so an emission whose
 * literal names itself in a form the inventory cannot read is refused.
 */
function checkEmission(
  node: AstNode,
  source: string,
  rel: string,
  refusals: string[],
): void {
  if (node.type !== "CallExpression") return;
  const callee = isNode(node.callee) ? node.callee : null;
  if (callee === null || callee.type !== "MemberExpression" || callee.computed)
    return;
  const property = isNode(callee.property) ? callee.property : null;
  if (
    property === null ||
    property.type !== "Identifier" ||
    property.name !== "event"
  )
    return;
  const emitted = (node.arguments as AstNode[])[1];
  if (!isNode(emitted) || emitted.type !== "ObjectExpression") return;
  const name = nameProperty(emitted);
  if (
    name !== null &&
    isNode(name.value) &&
    staticName(name.value, source) !== null
  )
    return;
  const at = name ?? emitted;
  refusals.push(
    `${rel}:${lineAt(source, at.start)}: an event emission whose name ` +
      `is not a string or template literal; write the name at the emission, ` +
      `or register its runtime family`,
  );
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
