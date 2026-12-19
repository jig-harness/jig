// Read-model benchmark. Drives the real hub storage operations on SQLite and
// on a PostgreSQL test adapter, rejects any wrong page before a timing is
// printed, then measures the copy layout against the pin layout.
//
//   bun design/hub-storage/benchmark/run.ts [--engine sqlite|postgres]
//     [--seconds N | --smoke] [--layout copy|pin] [--reverse]
//     [--inject stale|duplicate|unauthorized|newer]
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { strictOptions } from "../../../lib/cli.ts";
import { decodeJson, isRecord } from "../../../plugin/shared/guards.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { isolatedPostgres, withCleanup } from "../trial/isolation.ts";
import { actorResultFields, type ActorConfig } from "./actor.ts";
import { BenchmarkError } from "./errors.ts";
import { type Engine, type Fault, faults } from "./layouts.ts";
import {
  isJournalEvent,
  type JournalEvent,
  OracleFault,
  verifyCoverage,
  verifyJournal,
} from "./oracle.ts";
import { rebuild } from "./project.ts";
import { openBridge, postgresSchema } from "./postgres.ts";
import {
  type ActorResult,
  type RunReport,
  environment,
  markdown,
  summarize,
  sum,
} from "./report.ts";
import { provisionRows, provisionSqlite, seed } from "./seed.ts";
import {
  openStore,
  postgresRaw,
  sizeKiB,
  type Store,
  type Target,
} from "./store.ts";
import { checkRebuilt } from "./rebuilt.ts";
import { clock } from "./workload.ts";

interface Options {
  readonly engines: Engine[];
  readonly layouts: readonly ("copy" | "pin")[];
  readonly seconds: number;
  readonly inject: Fault | undefined;
}

const usage =
  "bun design/hub-storage/benchmark/run.ts [--engine sqlite|postgres] [--seconds N | --smoke] [--layout copy|pin] [--reverse] [--inject stale|duplicate|unauthorized|newer]";

/** The value of an option restricted to a closed set; undefined when absent. */
function choice<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  name: string,
): T | undefined {
  if (value === undefined) return undefined;
  const found = allowed.find((a) => a === value);
  if (!found) throw new BenchmarkError("usage", `unknown ${name}\n${usage}`);
  return found;
}

function parseOptions(argv: string[]): Options {
  const { values } = strictOptions(
    {
      args: argv,
      options: {
        engine: { type: "string" },
        seconds: { type: "string" },
        smoke: { type: "boolean" },
        reverse: { type: "boolean" },
        layout: { type: "string" },
        inject: { type: "string" },
      },
    },
    usage,
  );
  if (values.layout !== undefined && values.reverse)
    throw new BenchmarkError(
      "usage",
      `--reverse cannot be combined with --layout\n${usage}`,
    );
  if (values.smoke && values.seconds !== undefined)
    throw new BenchmarkError(
      "usage",
      `--smoke cannot be combined with --seconds\n${usage}`,
    );
  const engine = choice(
    values.engine,
    ["sqlite", "postgres"] as const,
    "engine",
  );
  const layout = choice(values.layout, ["copy", "pin"] as const, "layout");
  const inject = choice(values.inject, faults, "fault");
  const seconds = Number(values.seconds ?? (values.smoke ? 10 : 60));
  if (!Number.isInteger(seconds) || seconds < 2)
    throw new BenchmarkError(
      "usage",
      `--seconds needs an integer of at least 2\n${usage}`,
    );
  const both = values.reverse
    ? (["pin", "copy"] as const)
    : (["copy", "pin"] as const);
  return {
    engines: engine ? [engine] : ["sqlite", "postgres"],
    layouts: layout ? [layout] : both,
    seconds,
    inject,
  };
}

const actorPath = join(import.meta.dir, "actor.ts");

interface Child {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly lines: AsyncIterator<string>;
}

function spawnActor(cfg: ActorConfig): Child {
  const proc = Bun.spawn([process.execPath, actorPath, JSON.stringify(cfg)], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const input = Readable.fromWeb(proc.stdout as never);
  return { proc, lines: createInterface({ input })[Symbol.asyncIterator]() };
}

async function nextLine(child: Child, prefix: string): Promise<string> {
  for (;;) {
    const line = await child.lines.next();
    if (line.done)
      throw new BenchmarkError(
        "actor-ended",
        `an actor ended before sending ${prefix}`,
      );
    if (line.value.startsWith(prefix)) return line.value;
  }
}

function actorConfigs(
  base: Omit<ActorConfig, "role" | "index">,
): ActorConfig[] {
  const one = (role: ActorConfig["role"], count: number) =>
    Array.from({ length: count }, (_, index) => ({ ...base, role, index }));
  return [
    ...one("writer", 1),
    ...one("admission", 2),
    ...one("reader", 5),
    ...one("maintenance", 1),
  ];
}

function readJournal(dir: string): JournalEvent[] {
  return readdirSync(dir)
    .filter((f) => f.startsWith("journal-"))
    .flatMap((f) =>
      readFileSync(join(dir, f), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => decodeJson(l, isJournalEvent, `journal ${f}`)),
    );
}

interface Env {
  readonly dir: string;
  /** Administrative URL of the PostgreSQL container, when one is running. */
  readonly pgUrl: string | undefined;
}

/** A fresh, provisioned database for one run, and how to remove it. */
function prepare(
  engine: Engine,
  env: Env,
  name: string,
): { target: Target; drop: () => void } {
  if (engine === "sqlite") {
    const location = join(env.dir, `${name}.sqlite`);
    provisionSqlite(location);
    return { target: { engine, location }, drop: () => undefined };
  }
  if (!env.pgUrl)
    throw new BenchmarkError(
      "postgres-unavailable",
      "PostgreSQL is not running",
    );
  const admin = openBridge(env.pgUrl);
  const location = env.pgUrl.replace(/\/postgres$/, `/${name}`);
  try {
    admin.exec(`CREATE DATABASE ${name}`);
    const bridge = openBridge(location);
    try {
      bridge.exec(postgresSchema());
      provisionRows(postgresRaw(bridge));
    } finally {
      bridge.close();
    }
  } catch (error) {
    admin.close();
    throw error;
  }
  return {
    target: { engine, location },
    drop: () => {
      try {
        admin.exec(`DROP DATABASE ${name} WITH (FORCE)`);
      } finally {
        admin.close();
      }
    },
  };
}

const mix = {
  "source writer changes per second": 20,
  "admission processes": 2,
  "reader processes": 5,
  "viewers per reader": 2,
  "snapshots per viewer per second": 1,
  hosts: 50,
  repositories: 30,
  "open targets": 500,
};

/** Bytes the load wrote: SQLite counts the actors' own writes, PostgreSQL the WAL. */
function bytesWritten(
  results: ActorResult[],
  store: Store,
  lsn: string | undefined,
): number {
  if (store.engine === "sqlite")
    return results.reduce((n, r) => n + r.written, 0);
  return Number(
    store.raw.all(
      "SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), CAST(? AS pg_lsn)) AS d",
      [lsn],
    )[0]?.d,
  );
}

async function runOne(
  engine: Engine,
  layoutName: "copy" | "pin",
  opts: Options,
  env: Env,
): Promise<RunReport> {
  const name = `bench_${engine}_${layoutName}_${Date.now()}`;
  const dir = join(env.dir, name);
  mkdirSync(dir);
  const { target, drop } = prepare(engine, env, name);
  const children: Child[] = [];
  return await withCleanup(
    async () => {
      const base = {
        target,
        layout: layoutName,
        dir,
        seconds: opts.seconds,
        inject: opts.inject,
      };
      const configs = actorConfigs(base);
      for (const config of configs) children.push(spawnActor(config));
      for (const child of children) await nextLine(child, "ready");
      const store = openStore(target, layoutName);
      return await withCleanup(
        async () => {
          for (const statement of store.layout.ddl()) store.raw.run(statement);
          const seeded = seed(store);
          // Autovacuum would gather these within a minute; do not time without them.
          if (engine === "postgres") store.raw.run("ANALYZE");
          const lsn =
            engine === "postgres"
              ? String(
                  store.raw.all("SELECT pg_current_wal_lsn()::text AS lsn")[0]
                    ?.lsn,
                )
              : undefined;
          const baseKiB = store.sizeKiB();
          const begin = Date.now() + 2000;
          for (const child of children) {
            const sink = child.proc.stdin as {
              write(text: string): unknown;
              flush(): unknown;
            };
            sink.write(`go ${begin}\n`);
            sink.flush();
          }
          const results = await Promise.all(
            children.map(async (c, i) => {
              const role = configs[i]?.role;
              if (role === undefined)
                throw new Defect("an actor result has no configuration");
              return decodeJson(
                (await nextLine(c, "RESULT ")).slice(7),
                (value): value is ActorResult => isActorResult(value, role),
                "actor result",
              );
            }),
          );
          const codes = await Promise.all(children.map((c) => c.proc.exited));
          if (codes.some((code) => code !== 0))
            throw new BenchmarkError("actor-failed", "an actor failed");
          return await verifyAndMeasure(store, results, {
            seeded,
            lsn,
            baseKiB,
            dir,
            engine,
            layoutName,
            seconds: opts.seconds,
          });
        },
        () => store.close(),
      );
    },
    async () => {
      for (const child of children) child.proc.kill();
      await Promise.all(children.map((child) => child.proc.exited));
      drop();
    },
  );
}

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isNumberArray = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every(isNumber);
const hasKeys = (actual: object, names: readonly string[]) =>
  Object.keys(actual).length === names.length &&
  names.every((name) => Object.hasOwn(actual, name));
const isTimedEntry = (value: unknown): value is { sample: number[] } =>
  isRecord(value) &&
  Object.keys(value).length === 1 &&
  isNumberArray(value.sample);

function isActorResult(
  value: unknown,
  role: ActorConfig["role"],
): value is ActorResult {
  if (!isRecord(value)) return false;
  const { timed, extra, busy, written } = value;
  const want = actorResultFields[role];
  return (
    isNumber(busy) &&
    isNumber(written) &&
    isRecord(extra) &&
    hasKeys(extra, want.extra) &&
    want.extra.every((key) => isNumber(extra[key])) &&
    isRecord(timed) &&
    hasKeys(timed, want.timed) &&
    want.timed.every((key) => isTimedEntry(timed[key]))
  );
}

interface Facts {
  readonly seeded: number;
  readonly lsn: string | undefined;
  readonly baseKiB: number;
  readonly dir: string;
  readonly engine: Engine;
  readonly layoutName: string;
  readonly seconds: number;
}

/** The oracle runs first; only an accepted run is measured further. */
async function verifyAndMeasure(
  store: Store,
  results: ActorResult[],
  facts: Facts,
): Promise<RunReport> {
  const head = store.head();
  const bytes = bytesWritten(results, store, facts.lsn);
  const live = Math.max(...results.map((r) => r.extra.live ?? 0));
  const events = [
    ...readJournal(facts.dir),
    { k: "seed", seq: facts.seeded } as JournalEvent,
  ];
  verifyJournal(events, head);
  verifyCoverage(events, facts.seconds);
  store.transaction(false, (r) =>
    store.layout.prune(r, head - 300, Number.MAX_SAFE_INTEGER),
  );
  const finalKiB = sizeKiB(store.raw, store.layout.tables);
  const began = clock();
  store.transaction(false, (r) => rebuild(store.layout, r, head));
  const rebuildMs = Number((clock() - began).toFixed(2));
  checkRebuilt(store, events, head);
  const counts = {
    emittedPages: sum(results, "emitted"),
    suppressedPages: sum(results, "suppressed"),
    feedReads: sum(results, "feeds"),
    claims: sum(results, "claims"),
    staleEvidenceRetries: sum(results, "retries"),
    duplicateReceipts: sum(results, "duplicates"),
    busyRetries: results.reduce((n, r) => n + r.busy, 0),
    workHead: head,
  };
  return {
    engine: facts.engine,
    layout: facts.layoutName,
    seconds: facts.seconds,
    page1: summarize(results, "page1"),
    page1Work: summarize(results, "page1Work"),
    page2: summarize(results, "page2"),
    writerWait: summarize(results, "wait"),
    admission: summarize(results, "admission"),
    feedLag: summarize(results, "lag"),
    prune: summarize(results, "prune"),
    redaction: summarize(results, "redact"),
    rebuildMs,
    bytesWritten: bytes,
    liveKiB: live,
    finalKiB,
    baseKiB: facts.baseKiB,
    counts,
  };
}

async function runAll(
  opts: Options,
  env: Env,
): Promise<{ reports: RunReport[]; environments: unknown[] }> {
  const reports: RunReport[] = [];
  const environments: unknown[] = [];
  for (const layoutName of opts.layouts)
    for (const engine of opts.engines) {
      console.error(`running ${engine} ${layoutName} for ${opts.seconds} s`);
      reports.push(await runOne(engine, layoutName, opts, env));
    }
  for (const engine of opts.engines) {
    const { target, drop } = prepare(
      engine,
      env,
      `env_${engine}_${Date.now()}`,
    );
    await withCleanup(
      async () => {
        const store = openStore(target, "copy");
        await withCleanup(
          async () => {
            environments.push({
              target: engine,
              ...environment(store.raw, mix),
            });
          },
          () => store.close(),
        );
      },
      () => drop(),
    );
  }
  return { reports, environments };
}

/** Run the benchmark; the report is printed only after every run passed the oracle. */
async function benchmark(opts: Options) {
  const dir = mkdtempSync(join(homedir(), ".jig-bench-"));
  let out: { reports: RunReport[]; environments: unknown[] } | undefined;
  await withCleanup(
    async () => {
      if (opts.engines.includes("postgres"))
        await isolatedPostgres("bench", async (_name, url) => {
          out = await runAll(opts, { dir, pgUrl: url });
        });
      else out = await runAll(opts, { dir, pgUrl: undefined });
    },
    () => rmSync(dir, { recursive: true, force: true }),
  );
  if (!out) throw new Defect("the benchmark produced no report");
  for (const report of out.reports) console.log(JSON.stringify(report));
  for (const env of out.environments)
    console.log(JSON.stringify({ environment: env }));
  console.log(markdown(out.reports));
}

/** Run the benchmark as a command line: 1 for an oracle fault, 2 for any other. */
export async function benchmarkCli(argv: string[]): Promise<number> {
  try {
    await benchmark(parseOptions(argv));
    return 0;
  } catch (error) {
    console.error(
      error instanceof OracleFault
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error),
    );
    return error instanceof OracleFault ? 1 : 2;
  }
}

if (import.meta.main)
  process.exitCode = await benchmarkCli(process.argv.slice(2));
