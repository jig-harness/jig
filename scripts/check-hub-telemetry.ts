// Scope: the hub's telemetry registries (plugin/hub/telemetry/), through
// M11's reference checks (modules/M11-process-observability/reference):
//
//   1. the metric registry passes the no-dark-instruments check: every
//      declared metric names the source that wires it;
//   2. the event schema reads as M11's event-schema lint reads one, and its
//      top-level `event_types` block, the one the lint registers types
//      from, declares exactly the names of HUB_EVENT_NAMES, the closed set
//      an event's name is typed with (plugin/hub/core/observability.ts).
//      That the hub emits no event under another name is the type
//      checker's, and at run time the process adapter's, which refuses one
//      a type assertion got past;
//   3. the cadence registry reads as M11's heartbeat classifier reads one,
//      and declares exactly the jobs the hub runs (JOB_NAMES).
//
// That the hub's runs emit every declared metric, and that the events they
// emit pass the lint, is the emission-coverage test's
// (plugin/hub/__tests__/telemetry-coverage.test.ts), which the test stage
// runs. Exit 1 when a check fails, 2 when an input cannot be read.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import { readYaml } from "../lib/workflows.ts";
import { main as checkEvents } from "../modules/M11-process-observability/reference/event-schema-lint/check-events.ts";
import {
  HeartbeatInputError,
  parseRegistry,
} from "../modules/M11-process-observability/reference/heartbeat/classify-heartbeat.ts";
import { main as checkMetrics } from "../modules/M11-process-observability/reference/no-dark-instruments/check-metrics-wired.ts";
import { HUB_EVENT_NAMES } from "../plugin/hub/core/observability.ts";
import { JOB_NAMES } from "../plugin/hub/process/jobs.ts";

const TELEMETRY = "plugin/hub/telemetry";

/**
 * The event types the schema declares: the items of its top-level
 * `event_types` block, the one block M11's lint registers types from. A
 * `- type:` item under any other key declares nothing.
 */
function declaredEvents(doc: unknown): Set<string> {
  const block =
    typeof doc === "object" && doc !== null && !Array.isArray(doc)
      ? (doc as Record<string, unknown>).event_types
      : undefined;
  const declared = new Set<string>();
  if (!Array.isArray(block)) return declared;
  for (const item of block) {
    const type =
      typeof item === "object" && item !== null
        ? (item as Record<string, unknown>).type
        : undefined;
    if (typeof type === "string") declared.add(type);
  }
  return declared;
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
  const file = readYaml(schema);
  if ("error" in file) {
    console.error(file.error);
    return 2;
  }
  const declared = declaredEvents(file.doc);
  const typed: ReadonlySet<string> = new Set(HUB_EVENT_NAMES);
  const undeclared = [...typed].filter((name) => !declared.has(name));
  const unemitted = [...declared].filter((name) => !typed.has(name));
  for (const name of undeclared)
    console.log(
      `${schema}: does not declare ${name}, which HUB_EVENT_NAMES has`,
    );
  for (const name of unemitted)
    console.log(`${schema}: declares ${name}, which HUB_EVENT_NAMES lacks`);
  return undeclared.length + unemitted.length === 0 ? 0 : 1;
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
