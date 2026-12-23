// A benchmark process. The parent starts each actor with its role as JSON,
// the actor connects and reports "ready", then waits for "go <start>" so the
// parent can apply the candidate schema in between (connect() rejects any
// schema change). It prints one RESULT line and writes its journal file.
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  decodeJson,
  isRecord,
  isString,
} from "../../../plugin/shared/guards.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { swallow } from "../../../plugin/shared/errors.ts";
import { grantViewer } from "./grants.ts";
import type { Decision } from "../../../packages/hub/src/storage/connection.ts";
import { BenchmarkError } from "./errors.ts";
import { faults, type Fault } from "./layouts.ts";
import type { JournalEvent } from "./oracle.ts";
import { maintainClaim, maintainPurge, maintainSource } from "./project.ts";
import { runReader } from "./reader.ts";
import { snapshotTime } from "./snapshot.ts";
import { openStore, type Store, type Target } from "./store.ts";
import {
  allItems,
  changed,
  clock,
  forgeInstance,
  hostId,
  issueId,
  issueRepo,
  narrowScope,
  observationOf,
  profile,
  pullPartition,
  repoSlug,
  trackerPartition,
  until,
  viewerScope,
} from "./workload.ts";

export interface ActorConfig {
  readonly role: "writer" | "admission" | "reader" | "maintenance";
  readonly index: number;
  readonly target: Target;
  readonly layout: "copy" | "pin";
  readonly dir: string;
  readonly seconds: number;
  readonly inject: Fault | undefined;
}
type Journal = JournalEvent[];
type Timed = Record<string, number[]>;

const retention = 300;
const purgeTarget = issueId(77);
const issueTarget = (n: number) =>
  JSON.stringify([repoSlug(issueRepo(n)), issueId(n)]);

function ok(
  label: string,
  result: unknown,
): asserts result is { ok: true; changed: boolean } {
  const decision = result as { ok: boolean; changed?: boolean };
  if (!decision.ok)
    throw new BenchmarkError(
      "refused",
      `${label} was refused: ${JSON.stringify(decision)}`,
    );
}

async function writer(store: Store, cfg: ActorConfig, start: number) {
  const items = allItems();
  const journal: Journal = [];
  const wait: number[] = [];
  const lag: number[] = [];
  const total = 20 * cfg.seconds;
  let duplicates = 0;
  for (let i = 1; i <= total; i++) {
    const due = start + (i - 1) * 50;
    await until(due);
    const slot = (i - 1) % items.length;
    const next = changed(items[slot] as (typeof items)[number], i);
    items[slot] = next;
    const obs = observationOf(next);
    ok(
      "record",
      store.act(undefined, (ops) => ops.recordSourceObservation(obs as never))
        .result,
    );
    if (i === 21) {
      const repeat = store.act(undefined, (ops) =>
        ops.recordSourceObservation(obs as never),
      ).result;
      if (!repeat.ok || repeat.changed)
        throw new Defect("a duplicate receipt must be reported unchanged");
      duplicates++;
    }
    const partition =
      next.kind === "issue" ? trackerPartition : pullPartition(next.n);
    const pos = store.ops.nextSourceInvalidation(partition);
    if (!pos) throw new Defect("the recorded invalidation is missing");
    const applied = store.act(
      maintainSource(store.layout, pos.partition, pos.target),
      (ops) => ops.applySourceInvalidation(pos),
    );
    ok("apply", applied.result);
    lag.push(Date.now() - due);
    wait.push(applied.waitMs);
    ok(
      "confirm",
      store.act(undefined, (ops) =>
        ops.confirmSourceInvalidation(pos, Date.now()),
      ).result,
    );
    journal.push({ k: "item", seq: applied.seq, item: next });
  }
  return { journal, timed: { wait, lag }, extra: { duplicates } };
}

interface Claimer {
  readonly store: Store;
  readonly proc: number;
  readonly journal: Journal;
  readonly latency: number[];
  retries: number;
  offers: number;
  claims: number;
}

function watermarkOf(store: Store, n: number): number | undefined {
  const row = store.raw.all(
    "SELECT latest FROM source_fence WHERE p=? AND target=?",
    [trackerPartition, issueTarget(n)],
  )[0];
  return row ? Number(row.latest) : undefined;
}

type Outcome = "won" | "lost" | "gave-up";
const evaluations = new Map<number, number>();

interface Branch {
  readonly repo: string;
  readonly ref: string;
}

function offerWork(c: Claimer, n: number, branch: Branch, watermark: number) {
  const id = issueId(n);
  const host = hostId((c.claims * 2 + c.proc) % profile.hosts);
  const evaluation = (evaluations.get(n) ?? 0) + 1;
  evaluations.set(n, evaluation);
  const offerId = `o-${c.proc}-${c.offers++}`;
  const offer = c.store.act(undefined, (ops) =>
    ops.recordWorkOffer({
      workId: id,
      target: id,
      evidenceRevision: watermark,
      evaluation,
      remaining: 1,
      offerId,
      hostId: host,
      boot: `boot-${host}`,
      grantRevision: 1,
      expiresAtMs: Date.now() + 3_600_000,
      targets: [
        {
          kind: "branch",
          sourceInstanceId: forgeInstance,
          repositoryId: branch.repo,
          ref: branch.ref,
        },
      ],
      inputs: [
        { partition: trackerPartition, target: issueTarget(n), watermark },
      ],
    }),
  );
  if (offer.seq) c.journal.push({ k: "offer", seq: offer.seq });
  return { offer, offerId, host };
}

/** Stale evidence is retried and a contested branch may be lost. Any other
 * refusal fails the run: it would thin out the admission load unnoticed. */
const staleEvidence = (result: Decision) =>
  !result.ok && result.code === "stale-evidence";

/** Offer and claim one issue, retrying stale evidence at most twice. */
function claimIssue(
  c: Claimer,
  n: number,
  tick: number,
  contended: boolean,
): Outcome {
  const began = clock();
  const branch = branchFor(n, tick);
  const id = issueId(n);
  for (let attempt = 0; attempt <= 2; attempt++) {
    const watermark = watermarkOf(c.store, n);
    if (watermark === undefined) throw new Defect(`${id} has no evidence`);
    const { offer, offerId, host } = offerWork(c, n, branch, watermark);
    if (staleEvidence(offer.result)) {
      c.retries++;
      continue;
    }
    ok("offer", offer.result);
    const claim = c.store.act(maintainClaim(c.store.layout, id), (ops) =>
      ops.claimWork({
        hostId: host,
        boot: `boot-${host}`,
        grantRevision: 1,
        nowMs: Date.now(),
        offerId,
        leaseId: `l-${offerId}`,
        expiresAtMs: Date.now() + 3_600_000,
      }),
    );
    if (claim.result.ok) {
      c.journal.push({ k: "claim", seq: claim.seq, id });
      c.latency.push(clock() - began);
      c.claims++;
      return "won";
    }
    if (staleEvidence(claim.result)) {
      c.retries++;
      continue;
    }
    if (contended && claim.result.code === "exclusive-target-conflict")
      return "lost";
    ok("claim", claim.result);
  }
  return "gave-up";
}

function branchFor(n: number, tick: number): Branch {
  if (tick % 5 === 4)
    return {
      repo: repoSlug(Math.floor(tick / 5) % profile.repositories),
      ref: `refs/heads/contend-${Math.floor(tick / 5)}`,
    };
  return { repo: repoSlug(issueRepo(n)), ref: `refs/heads/work-${issueId(n)}` };
}

async function admission(store: Store, cfg: ActorConfig, start: number) {
  const c: Claimer = {
    store,
    proc: cfg.index,
    journal: [],
    latency: [],
    retries: 0,
    offers: 0,
    claims: 0,
  };
  const pool = Array.from({ length: profile.issues }, (_, n) => n).filter(
    (n) => n % 2 === cfg.index && issueId(n) !== purgeTarget,
  );
  let next = 0;
  for (let tick = 0; tick < cfg.seconds * 2; tick++) {
    await until(start + tick * 500);
    const n = pool[next];
    if (n === undefined) break;
    const contended = tick % 5 === 4;
    const outcome = claimIssue(c, n, tick, contended);
    if (contended)
      c.journal.push({
        k: "contend",
        round: Math.floor(tick / 5),
        id: issueId(n),
        outcome,
      });
    // A lost contention keeps its issue for a normal claim on the next tick.
    if (outcome === "won" || (outcome === "gave-up" && !contended)) next++;
  }
  return {
    journal: c.journal,
    timed: { admission: c.latency },
    extra: { retries: c.retries, claims: c.claims },
  };
}

async function maintenance(store: Store, cfg: ActorConfig, start: number) {
  const journal: Journal = [];
  const prune: number[] = [];
  const redact: number[] = [];
  const live: number[] = [];
  const narrowAt = Math.max(2, Math.round(cfg.seconds * 0.4));
  const purgeAt = Math.max(3, Math.round(cfg.seconds * 0.6));
  for (let tick = 0; tick < cfg.seconds; tick++) {
    const scheduledAt = start + tick * 1000 + 500;
    await until(scheduledAt);
    live.push(store.sizeKiB());
    const t0 = clock();
    const floor = store.head() - retention;
    store.transaction(false, (r) =>
      store.layout.prune(r, floor, snapshotTime(scheduledAt)),
    );
    prune.push(clock() - t0);
    if (tick === narrowAt)
      journal.push(grantViewer(store, 1, 2, narrowScope(viewerScope(1))));
    if (tick === purgeAt) {
      const from = Date.now();
      const t1 = clock();
      const done = store.act(maintainPurge(store.layout, purgeTarget), (ops) =>
        ops.recordWorkControl({
          requestId: "purge-1",
          target: purgeTarget,
          action: "stop",
          actor: "bench",
          revision: 1,
        }),
      );
      ok("purge", done.result);
      redact.push(clock() - t1);
      journal.push({
        k: "purge",
        seq: done.seq,
        id: purgeTarget,
        window: { from, to: Date.now() },
      });
    }
  }
  return {
    journal,
    timed: { prune, redact },
    extra: { live: Math.max(...live) },
  };
}

async function reader(store: Store, cfg: ActorConfig, start: number) {
  const viewers = [2 * cfg.index, 2 * cfg.index + 1];
  const { result, journal } = await runReader(store, {
    viewers,
    start,
    seconds: cfg.seconds,
    inject: cfg.inject,
  });
  const { page1, page1Wait, page2, ...extra } = result;
  const page1Work = page1.map((ms, i) => ms - (page1Wait[i] ?? 0));
  return { journal, timed: { page1, page1Work, page2 }, extra };
}

const roles = { writer, admission, maintenance, reader };

const writtenBytes = () =>
  Number(
    /^write_bytes:\s*(\d+)/m.exec(readFileSync("/proc/self/io", "utf8"))?.[1] ??
      0,
  );

async function main(cfg: ActorConfig) {
  const dir = scratchPath(cfg.dir, (name) => name.startsWith("bench_"));
  if (dir === undefined)
    throw new Defect(
      `the journal directory ${cfg.dir} is not a benchmark scratch directory`,
    );
  const store = openStore(cfg.target, cfg.layout);
  console.log("ready");
  const lines = createInterface({ input: process.stdin });
  let start = 0;
  for await (const line of lines) {
    if (line.startsWith("go ")) {
      start = Number(line.slice(3));
      break;
    }
  }
  lines.close();
  const before = writtenBytes();
  const done = await roles[cfg.role](store, cfg, start);
  checkResultFields(cfg.role, done);
  // Taken before the journal is written, which is no part of the load.
  const written = writtenBytes() - before;
  const summary = Object.fromEntries(
    Object.entries(done.timed as Timed).map(([k, v]) => [k, { sample: v }]),
  );
  appendFileSync(
    join(dir, `journal-${cfg.role}${cfg.index}.jsonl`),
    `${done.journal.map((e) => JSON.stringify(e)).join("\n")}\n`,
  );
  console.log(
    `RESULT ${JSON.stringify({ timed: summary, extra: done.extra, busy: store.busy, written })}`,
  );
  store.close();
}

const roleNames = ["writer", "admission", "reader", "maintenance"] as const;
const layouts = ["copy", "pin"] as const;
const includes = <T extends string>(
  list: readonly T[],
  value: unknown,
): value is T => isString(value) && (list as readonly string[]).includes(value);

/** The timed and extra fields each role returns, the source for result checks. */
export const actorResultFields: Record<
  ActorConfig["role"],
  { readonly timed: readonly string[]; readonly extra: readonly string[] }
> = {
  writer: { timed: ["wait", "lag"], extra: ["duplicates"] },
  admission: { timed: ["admission"], extra: ["retries", "claims"] },
  maintenance: { timed: ["prune", "redact"], extra: ["live"] },
  reader: {
    timed: ["page1", "page1Work", "page2"],
    extra: ["emitted", "suppressed", "feeds"],
  },
};

function checkResultFields(
  role: ActorConfig["role"],
  done: { timed: Record<string, number[]>; extra: object },
) {
  const want = actorResultFields[role];
  const same = (actual: object, names: readonly string[]) =>
    Object.keys(actual).length === names.length &&
    names.every((name) => Object.hasOwn(actual, name));
  if (!same(done.timed, want.timed) || !same(done.extra, want.extra))
    throw new Defect(`role ${role} returned unexpected result fields`);
}

/** A scratch name: no separators or dot segments, only name characters. */
const safeName = (value: string) =>
  /^[A-Za-z0-9._-]+$/.test(value) && value !== "." && value !== "..";

/** A run's scratch path: a name in a `.jig-bench-*` directory under the home.
 * The path is rebuilt from its validated parts, never used as given. */
function scratchPath(
  value: string,
  name: (base: string) => boolean,
): string | undefined {
  const path = resolve(value);
  const scratch = dirname(path);
  const scratchName = basename(scratch);
  const base = basename(path);
  if (dirname(scratch) !== resolve(homedir())) return undefined;
  if (!safeName(scratchName) || !scratchName.startsWith(".jig-bench-"))
    return undefined;
  if (!safeName(base) || !name(base)) return undefined;
  return join(homedir(), scratchName, base);
}

/** The journal directory is one run's scratch directory under the home. */
const isJournalDir = (value: unknown): value is string =>
  isString(value) &&
  scratchPath(value, (name) => name.startsWith("bench_")) !== undefined;

/** A PostgreSQL URL for a benchmark database on the loopback host. */
function isPostgresUrl(value: unknown): value is string {
  if (!isString(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    swallow(error, "the PostgreSQL URL cannot be parsed");
    return false;
  }
  let database: string;
  try {
    database = decodeURIComponent(url.pathname.slice(1));
  } catch (error) {
    swallow(error, "the database name in the PostgreSQL URL cannot be decoded");
    return false;
  }
  return (
    url.protocol === "postgres:" &&
    url.hostname === "127.0.0.1" &&
    safeName(database) &&
    database.startsWith("bench_")
  );
}

/** The target is a loopback PostgreSQL benchmark database or a SQLite file in
 * the run's scratch directory. */
function isRunTarget(value: unknown): value is Target {
  if (!isRecord(value)) return false;
  if (value.engine === "postgres") return isPostgresUrl(value.location);
  return (
    value.engine === "sqlite" &&
    isString(value.location) &&
    scratchPath(value.location, (name) => name.startsWith("bench_")) !==
      undefined
  );
}

const isCount = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min;

function isActorConfig(value: unknown): value is ActorConfig {
  if (!isRecord(value)) return false;
  const { role, index, target, layout, dir, seconds, inject } = value;
  return (
    includes(roleNames, role) &&
    isCount(index, 0) &&
    isRunTarget(target) &&
    includes(layouts, layout) &&
    isJournalDir(dir) &&
    isCount(seconds, 2) &&
    (inject === undefined || includes(faults, inject))
  );
}

if (import.meta.main)
  await main(
    decodeJson(process.argv[2] ?? "{}", isActorConfig, "actor config"),
  );
