// Scope: the hub's telemetry registries (plugin/hub/telemetry/), through
// M11's reference checks (modules/M11-process-observability/reference):
//
//   1. the metric registry passes the no-dark-instruments check: every
//      declared metric names the source that wires it;
//   2. the event schema reads as M11's event-schema lint reads one, and
//      every event name the hub's source emits (`name: "hub.…"` outside its
//      tests, plus the closed set the webhook outcomes build at runtime,
//      `WEBHOOK_OUTCOME_EVENTS`) is declared in it;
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

/** The literal event names the hub's source emits, with the file each is in. */
export function emittedEventNames(root: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of walk(join(root, HUB), [
    ".git",
    "node_modules",
    "__tests__",
    "vendor",
  ])) {
    if (!file.endsWith(".ts")) continue;
    const text = readFileSync(join(root, HUB, file), "utf8");
    for (const match of text.matchAll(/\bname:\s*"(hub\.[a-z][a-z.-]*)"/g))
      if (match[1] !== undefined && !found.has(match[1]))
        found.set(match[1], `${HUB}/${file}`);
  }
  return found;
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
  // The webhook outcomes build their event names at runtime
  // (`hub.webhook.${outcome}`), so no source scan can see them: their
  // closed set is checked against the schema by name.
  const missing = [
    ...emittedEventNames(root),
    ...WEBHOOK_OUTCOME_EVENTS.map(
      (name) => [name, `${HUB}/core/webhooks.ts`] as const,
    ),
  ].filter(([name]) => !declared.has(name));
  for (const [name, file] of missing)
    console.log(
      `${file}: emits ${name}, which ${TELEMETRY}/event-schema.yaml does not declare`,
    );
  return missing.length === 0 ? 0 : 1;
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
