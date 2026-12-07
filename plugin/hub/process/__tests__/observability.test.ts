/**
 * The process adapter's taps: a tap that throws is reported as a defect
 * through the port it taps, counted under `hub_defects` as the boundary
 * `tap`, and never keeps the other taps from hearing the record.
 */
import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import type {
  MetricSample,
  ObservabilityPort,
} from "../../core/observability.ts";
import type { UnitContext } from "../../core/unit.ts";
import { type TelemetryRecord, tappedObservability } from "../observability.ts";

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
