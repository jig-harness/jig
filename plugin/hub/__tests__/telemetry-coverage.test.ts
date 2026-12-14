/**
 * The hub's emission coverage: the hub runs over fixtures
 * (`telemetry-scenarios.ts`), and every metric its registry declares must
 * have been emitted by some run, since M11's no-dark-instruments check
 * reads the registry alone and cannot tell. The events the runs emitted,
 * as a collector receives them, pass M11's event-schema lint against the
 * hub's schema. A fixture's token and comment text reach no line the
 * runs wrote.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as checkEvents } from "../../../modules/M11-process-observability/reference/event-schema-lint/check-events.ts";
import { readYaml } from "../../../lib/workflows.ts";
import { currentMs } from "../../shared/time.ts";
import type { TelemetryRecord } from "../process/observability.ts";
import { hubSinks } from "../process/sinks.ts";
import {
  defect,
  failureQuotingComment,
  intakeAndFeed,
  leakyEmissions,
  processSignals,
  type Recorder,
  recorder,
  redrive,
  worldPasses,
} from "./telemetry-scenarios.ts";

const TELEMETRY = join(import.meta.dir, "..", "telemetry");
const TOKEN = `ghp_${"Q7rT9xLm2Vb4Nc8Zp1Kd6Wf3Hs5Jy0Ae"}`;
const COMMENT = "please do not export this comment text";

/**
 * The metric ids the registry declares, read as the YAML parser reads the
 * file: a quoted `id` or one under a bare list marker is an id here too,
 * so a declaration in any accepted form is held to the coverage.
 */
export function declaredMetrics(path: string): string[] {
  const file = readYaml(path);
  if ("error" in file) throw new Error(file.error);
  const metrics = (file.doc as { metrics?: unknown }).metrics;
  if (!Array.isArray(metrics)) return [];
  return metrics.flatMap((one) => {
    const id = (one as { id?: unknown }).id;
    return typeof id === "string" ? [id] : [];
  });
}

/** The declared metrics no run emitted. */
export function unemitted(
  declared: readonly string[],
  emitted: ReadonlySet<string>,
): string[] {
  return declared.filter((id) => !emitted.has(id));
}

/** An exported record as one line of M11's logfmt event stream. */
function logfmt(record: TelemetryRecord): string {
  const token = (value: unknown) => String(value).replace(/\s+/g, "_") || "_";
  const fields = Object.entries(record.fields ?? {}).map(
    ([key, value]) => `${key}=${token(value)}`,
  );
  return [
    `type=${record.name}`,
    ...(record.code === undefined ? [] : [`code=${token(record.code)}`]),
    ...fields,
  ].join(" ");
}

let rec: Recorder;
let scratch: string;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "hub-coverage-"));
  rec = recorder();
  await intakeAndFeed(rec, `${COMMENT} ${TOKEN}`);
  await worldPasses(rec);
  await redrive(rec);
  await defect(rec);
  await processSignals(rec, join(scratch, "outbound.sqlite"));
}, 60_000);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("every metric the registry declares is emitted by some run", () => {
  const declared = declaredMetrics(join(TELEMETRY, "metrics-registry.yaml"));
  expect(declared.length).toBeGreaterThan(0);
  expect(unemitted(declared, rec.metrics)).toEqual([]);
  // What the runs emitted is declared too, so the registry is the whole set.
  expect([...rec.metrics].filter((name) => !declared.includes(name))).toEqual(
    [],
  );
});

test("owner control emits each transition without host claims or challenges", () => {
  const controls = rec.records.filter(
    (record) => record.name === "hub.owner.control",
  );
  expect(controls.map((record) => record.fields)).toEqual([
    { outcome: "disabled" },
    { outcome: "undo-requested" },
    { outcome: "undo-cancelled" },
    { outcome: "undo-requested" },
    { outcome: "undone" },
  ]);
});

test("a metric declared but never emitted fails the coverage", () => {
  const declared = declaredMetrics(join(TELEMETRY, "metrics-registry.yaml"));
  expect(unemitted([...declared, "hub_never_emitted"], rec.metrics)).toEqual([
    "hub_never_emitted",
  ]);
});

test("a declaration in any form the YAML parser accepts is held to the coverage", () => {
  const fixture = join(scratch, "quoted-registry.yaml");
  writeFileSync(
    fixture,
    [
      "metrics:",
      '  - "id": hub_quoted_id',
      "    description: a quoted key and value",
      "    source: plugin/hub/core/webhooks.ts",
      "    owner: hub",
    ].join("\n"),
  );
  expect(declaredMetrics(fixture)).toEqual(["hub_quoted_id"]);
});

test("the events the runs emitted pass M11's event-schema lint", () => {
  const stream = join(scratch, "events.log");
  expect(rec.records.length).toBeGreaterThan(0);
  writeFileSync(stream, `${rec.records.map(logfmt).join("\n")}\n`);
  expect(
    checkEvents([stream], { SCHEMA: join(TELEMETRY, "event-schema.yaml") }),
  ).toBe(0);
});

test("an event the schema does not declare fails the lint", () => {
  const stream = join(scratch, "unknown.log");
  writeFileSync(stream, "type=hub.never.declared source=github\n");
  expect(
    checkEvents([stream], { SCHEMA: join(TELEMETRY, "event-schema.yaml") }),
  ).toBe(1);
});

test("a fixture's token and comment text reach no log line and no OTLP export", async () => {
  const leaky = recorder();
  await intakeAndFeed(leaky, `${COMMENT} ${TOKEN}`);
  leakyEmissions(leaky, TOKEN, COMMENT);
  const sent: string[] = [];
  const sinks = hubSinks({
    settings: {
      collector: { endpoint: "http://127.0.0.1:4318", headers: {} },
      monitor: null,
      spendBaseline: {},
    },
    ledger: join(scratch, "outbound.sqlite"),
    version: "0.0.0",
    ports: { clock: { now: currentMs }, observability: leaky.port },
    fetchImpl: (async (_url: string, init: RequestInit) => {
      sent.push(String(init.body));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch,
  });
  for (const record of leaky.exported) sinks.tap(record);
  await sinks.flush();
  expect(leaky.lines.length).toBeGreaterThan(0);
  expect(sent.length).toBe(2);
  for (const line of [...leaky.lines, ...sent]) {
    expect(line).not.toContain(TOKEN);
    expect(line).not.toContain(COMMENT);
    expect(line).not.toContain("user:");
  }
  // The local log keeps a reason, scrubbed; an export never carries one.
  expect(
    leaky.lines.some((line) =>
      line.includes("GitHub answered with [redacted]"),
    ),
  ).toBe(true);
  expect(sent.some((body) => body.includes("GitHub answered"))).toBe(false);
});

test("a failure's reason that quotes comment text stays in the local log and reaches no exported line", async () => {
  const quoting = recorder();
  await failureQuotingComment(quoting, COMMENT);
  const sent: string[] = [];
  const sinks = hubSinks({
    settings: {
      collector: { endpoint: "http://127.0.0.1:4318", headers: {} },
      monitor: null,
      spendBaseline: {},
    },
    ledger: join(scratch, "outbound.sqlite"),
    version: "0.0.0",
    ports: { clock: { now: currentMs }, observability: quoting.port },
    fetchImpl: (async (_url: string, init: RequestInit) => {
      sent.push(String(init.body));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch,
  });
  for (const record of quoting.exported) sinks.tap(record);
  await sinks.flush();
  expect(sent.some((body) => body.includes("hub.job.failed"))).toBe(true);
  for (const line of [
    ...sent,
    ...quoting.exported.map((record) => JSON.stringify(record)),
  ])
    expect(line).not.toContain(COMMENT);
  // The local log keeps the reason for the person who runs the hub.
  expect(quoting.lines.some((line) => line.includes(COMMENT))).toBe(true);
});
