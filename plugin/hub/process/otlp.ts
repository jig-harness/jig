/**
 * The hub's telemetry as OTLP over HTTP with JSON bodies, the
 * OpenTelemetry protocol's portable form: events, spans and defects as log
 * records (`/v1/logs`), metric samples as gauge data points
 * (`/v1/metrics`). What a record carries was checked before it reached the
 * buffer (`observability.ts`), so this only reshapes it.
 */
import type { Field } from "../core/observability.ts";
import type { TelemetryRecord } from "./observability.ts";

type AnyValue =
  | { readonly stringValue: string }
  | { readonly doubleValue: number }
  | { readonly intValue: string }
  | { readonly boolValue: boolean };

interface KeyValue {
  readonly key: string;
  readonly value: AnyValue;
}

function anyValue(value: Field): AnyValue {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number")
    return Number.isSafeInteger(value)
      ? { intValue: String(value) }
      : { doubleValue: value };
  return { stringValue: value };
}

function attributes(values: Readonly<Record<string, Field>>): KeyValue[] {
  return Object.entries(values).map(([key, value]) => ({
    key,
    value: anyValue(value),
  }));
}

/** Epoch milliseconds as OTLP's nanoseconds, a decimal string. */
function nanos(ms: number): string {
  return `${BigInt(Math.max(0, Math.trunc(ms))) * 1_000_000n}`;
}

function resource(version: string) {
  return {
    attributes: attributes({
      "service.name": "jig-hub",
      "service.version": version,
    }),
  };
}

const SCOPE = { name: "jig-hub" };

/** The log records of `records` that are not metrics, as one `/v1/logs` body. */
export function otlpLogs(
  records: readonly TelemetryRecord[],
  version: string,
): unknown {
  const logRecords = records
    .filter((record) => record.kind !== "metric")
    .map((record) => ({
      timeUnixNano: nanos(record.at),
      severityText:
        record.kind === "defect" || record.code !== undefined ? "WARN" : "INFO",
      body: { stringValue: record.name },
      attributes: attributes({
        "jig.kind": record.kind,
        "jig.unit": record.unit,
        ...(record.code === undefined ? {} : { "jig.code": record.code }),
        ...(record.startedAt === undefined
          ? {}
          : { "jig.started_at_ms": record.startedAt }),
        ...record.fields,
      }),
    }));
  return {
    resourceLogs: [
      {
        resource: resource(version),
        scopeLogs: [{ scope: SCOPE, logRecords }],
      },
    ],
  };
}

/** The metric samples of `records`, one gauge per name, as one `/v1/metrics` body. */
export function otlpMetrics(
  records: readonly TelemetryRecord[],
  version: string,
): unknown {
  const byName = new Map<string, TelemetryRecord[]>();
  for (const record of records) {
    if (record.kind !== "metric") continue;
    const list = byName.get(record.name) ?? [];
    list.push(record);
    byName.set(record.name, list);
  }
  const metrics = [...byName].map(([name, samples]) => ({
    name,
    gauge: {
      dataPoints: samples.map((sample) => ({
        timeUnixNano: nanos(sample.at),
        asDouble: sample.value ?? 0,
        attributes: attributes({ ...sample.labels, "jig.unit": sample.unit }),
      })),
    },
  }));
  return {
    resourceMetrics: [
      {
        resource: resource(version),
        scopeMetrics: [{ scope: SCOPE, metrics }],
      },
    ],
  };
}
