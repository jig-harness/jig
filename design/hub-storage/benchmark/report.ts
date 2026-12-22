// Aggregates the actors' samples into the report: one JSON line per engine
// and layout, then a Markdown table. Nothing here runs before the oracle
// accepted the run.
import { cpus, freemem, loadavg, release, totalmem } from "node:os";
import { readFileSync } from "node:fs";
import { isRecord } from "../../../lib/record.ts";
import type { Raw } from "./layouts.ts";
import { type Stats, stats } from "./workload.ts";

export interface ActorResult {
  readonly timed: Record<string, { sample: number[] }>;
  readonly extra: Record<string, number>;
  readonly busy: number;
  readonly written: number;
}

export interface RunReport {
  readonly engine: string;
  readonly layout: string;
  readonly seconds: number;
  readonly page1: Stats;
  /** Page 1 without the wait for the publication transaction to begin. */
  readonly page1Work: Stats;
  readonly page2: Stats;
  readonly writerWait: Stats;
  readonly admission: Stats;
  readonly feedLag: Stats;
  readonly prune: Stats;
  readonly redaction: Stats;
  readonly rebuildMs: number;
  readonly bytesWritten: number;
  readonly liveKiB: number;
  readonly finalKiB: number;
  readonly baseKiB: number;
  readonly counts: Record<string, number>;
}

function merged(results: ActorResult[], key: string): number[] {
  return results.flatMap((r) => r.timed[key]?.sample ?? []);
}
export const sum = (results: ActorResult[], key: string) =>
  results.reduce((n, r) => n + (r.extra[key] ?? 0), 0);
export const summarize = (results: ActorResult[], key: string) =>
  stats(merged(results, key));

const cell = (s: Stats) => `${s.p50} / ${s.p95} / ${s.p99} / ${s.max}`;
const columns: [string, (r: RunReport) => string][] = [
  ["Engine", (r) => r.engine],
  ["Layout", (r) => r.layout],
  ["Page 1", (r) => cell(r.page1)],
  ["Page 1 after lock", (r) => cell(r.page1Work)],
  ["Page 2", (r) => cell(r.page2)],
  ["Writer wait", (r) => cell(r.writerWait)],
  ["Admission", (r) => cell(r.admission)],
  ["Feed lag", (r) => cell(r.feedLag)],
  ["Prune", (r) => cell(r.prune)],
  ["Redaction", (r) => cell(r.redaction)],
  ["Rebuild ms", (r) => String(r.rebuildMs)],
  ["Written KiB", (r) => String(Math.round(r.bytesWritten / 1024))],
  ["Live KiB", (r) => String(Math.round(r.liveKiB))],
  ["Final KiB", (r) => String(Math.round(r.finalKiB))],
];

/** The Markdown table; each timing cell is p50 / p95 / p99 / max in milliseconds. */
export function markdown(reports: RunReport[]): string {
  const head = `| ${columns.map(([name]) => name).join(" | ")} |`;
  const rule = `| ${columns.map(([name]) => (name === "Engine" || name === "Layout" ? "---" : "---:")).join(" | ")} |`;
  const rows = reports.map(
    (r) => `| ${columns.map(([, f]) => f(r)).join(" | ")} |`,
  );
  return ["", head, rule, ...rows, ""].join("\n");
}

function cpuModel(): string {
  try {
    return (
      /model name\s*:\s*(.*)/.exec(
        readFileSync("/proc/cpuinfo", "utf8"),
      )?.[1] ?? "unknown"
    );
  } catch {
    return "unknown";
  }
}

const settings = {
  sqlite: [
    "journal_mode",
    "synchronous",
    "busy_timeout",
    "page_size",
    "wal_autocheckpoint",
    "foreign_keys",
    "cache_size",
  ],
  postgres: [
    "shared_buffers",
    "synchronous_commit",
    "fsync",
    "full_page_writes",
    "wal_level",
    "max_wal_size",
    "default_transaction_isolation",
    "statement_timeout",
  ],
} as const;

/** Environment values with bigint pragmas as numbers, so JSON can print them. */
function plain(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(plain);
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, plain(entry)]),
    );
  return value;
}

/** Hardware, engine version, settings and the traffic mix of a run. */
export function environment(raw: Raw, mix: Record<string, number | string>) {
  const version =
    raw.engine === "sqlite"
      ? `SQLite ${String(raw.all("SELECT sqlite_version() AS v")[0]?.v)}`
      : String(raw.all("SELECT version() AS v")[0]?.v);
  const pragmas = Object.fromEntries(
    raw.engine === "sqlite"
      ? settings.sqlite.map((name) => [
          name,
          Object.values(raw.all(`PRAGMA ${name}`)[0] ?? {})[0],
        ])
      : settings.postgres.map((name) => [
          name,
          Object.values(raw.all(`SHOW ${name}`)[0] ?? {})[0],
        ]),
  );
  return {
    cpu: cpuModel(),
    cores: cpus().length,
    memoryGiB: Math.round(totalmem() / 2 ** 30),
    freeGiB: Math.round(freemem() / 2 ** 30),
    loadAverage: loadavg().map((n) => Number(n.toFixed(2))),
    os: `${process.platform} ${release()}`,
    bun: Bun.version,
    engine: version,
    settings: plain(pragmas),
    mix,
  };
}
