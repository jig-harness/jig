/**
 * The process adapter's taps: a tap that throws is reported as a defect
 * through the port it taps, counted under `hub_defects` as the boundary
 * `tap`, and never keeps the other taps from hearing the record. An event
 * whose name a type assertion got past the type checker is refused before
 * it is written or exported.
 */
import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import type {
  HubEventName,
  MetricSample,
  ObservabilityPort,
} from "../../core/observability.ts";
import type { UnitContext } from "../../core/unit.ts";
import {
  processObservability,
  type TelemetryRecord,
  tappedObservability,
  UNDECLARED_EVENT,
} from "../observability.ts";

const CONTEXT: UnitContext = {
  unit: "webhook:github",
  signal: new AbortController().signal,
  deadlineAt: Number.MAX_SAFE_INTEGER,
};

test("a tap that throws is a defect of the boundary tap, and the other taps still run", () => {
  const defects: string[] = [];
  const metrics: MetricSample[] = [];
  const base: ObservabilityPort = {
    event: () => ok(undefined),
    metric: (_context, sample) => {
      metrics.push(sample);
      return ok(undefined);
    },
    span: () => ok(undefined),
    defect: (context, defect) => {
      defects.push(`${context.unit} ${defect.message}`);
      return ok(undefined);
    },
  };
  const heard: TelemetryRecord[] = [];
  const port = tappedObservability(
    base,
    [
      () => {
        throw new Error("a tap's bug");
      },
      (record) => heard.push(record),
    ],
    () => 1,
  );
  port.metric(CONTEXT, {
    name: "hub_webhook_received",
    value: 1,
    at: 1,
    labels: { source: "github" },
  });
  expect(heard.map((record) => record.name)).toEqual(["hub_webhook_received"]);
  expect(defects).toEqual(["hub:tap hub:tap threw: a tap's bug"]);
  expect(metrics).toContainEqual({
    name: "hub_defects",
    value: 1,
    at: 1,
    labels: { boundary: "tap" },
  });
});

test("an event under a name asserted past the type checker is refused: no line, no tap, a defect of the boundary event", () => {
  const lines: string[] = [];
  const heard: TelemetryRecord[] = [];
  const port = tappedObservability(
    processObservability(
      (line) => lines.push(line),
      () => 1,
    ),
    [(record) => heard.push(record)],
    () => 1,
  );
  const sent = port.event(CONTEXT, {
    name: "hub.undeclared" as HubEventName,
    at: 1,
    fields: {},
  });
  expect(sent.ok ? null : sent.failure.code).toBe(UNDECLARED_EVENT);
  const written = lines.map((line) => JSON.parse(line));
  expect(written.filter((one) => one.kind === "event")).toEqual([]);
  expect(written.filter((one) => one.kind === "defect")).toHaveLength(1);
  expect(heard.filter((record) => record.kind === "event")).toEqual([]);
  expect(heard).toContainEqual(
    expect.objectContaining({
      kind: "metric",
      name: "hub_defects",
      labels: { boundary: "event" },
    }),
  );
  port.event(CONTEXT, { name: "hub.sink.test", at: 1, fields: {} });
  expect(heard.filter((record) => record.kind === "event")).toHaveLength(1);
});

test("the untapped adapter refuses an undeclared name too, and logs a defect in its place", () => {
  const lines: string[] = [];
  const port = processObservability(
    (line) => lines.push(line),
    () => 1,
  );
  const sent = port.event(CONTEXT, {
    name: "hub.undeclared" as HubEventName,
    at: 1,
    fields: {},
  });
  expect(sent.ok).toBe(false);
  expect(lines.map((line) => JSON.parse(line).kind)).toEqual(["defect"]);
});
