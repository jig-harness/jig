// Scope: one Team load run against the installed Hub. Hosts, pages and the
// source are played by this process; the Hub is its own program with its own
// listeners, database and recovery log.
import { statSync } from "node:fs";
import { HubRefusal } from "../../../packages/protocol/src/enrollment-failure.ts";
import { type Program, withProgram } from "../hub-program-install.ts";
import { HubFixtureError } from "../hub-server-data.ts";
import { sendRequest } from "../hub-server-wire.ts";
import { readHub } from "../hub-sources-fixture.ts";
import {
  administer,
  claimEach,
  joinHost,
  type LoadHost,
  usageReport,
  withWalk,
} from "./fleet.ts";
import {
  allow,
  openPage,
  type Page,
  type PageLog,
  readAll,
  watch,
} from "./pages.ts";
import { type Count, percentile, type Profile, type Times } from "./profile.ts";
import { type Change, openTeamSources, type TeamSources } from "./sources.ts";

const HOUR = 3_600_000;
/** A new Hub admits nothing for its first minutes. */
const HOLD_MS = 360_000;
/** The Hub lets one address start this many joins in an hour. */
const JOINS_PER_HOUR = 10;
/** Evidence stays 28 days after its day. */
const PAST_MS = 31 * 24 * HOUR;
/** The first upkeep pass of a start waits this long. The burst is around it. */
const UPKEEP_AFTER_MS = 60_000;
/** The Hub takes eight reports at a time and tells the others to come back. */
const REPORTS_AT_ONCE = 5;
/** GitHub gives up on an answer after this long. */
const DELIVERY_ENDS_MS = 10_000;
/** An answer may be under way when a grant changes, but not for this long. */
const UNDER_WAY_MS = 500;
const RELOAD_EVERY_MS = 5_000;
/** A usage report waits this long at most for every lease's first renewal. */
const FIRST_RENEWALS_WITHIN_MS = 20_000;
export const WALK_SETTLE_MS = 10_000;

type Listeners = Parameters<Parameters<Program["serve"]>[0]>[0];
type Claims = Awaited<ReturnType<typeof claimEach>>;

/** What a test may change of a run's order. */
export interface LoadOptions {
  /** How long the first host waits before its first renewal, as on a slow
   * machine. */
  readonly holdFirstRenewalMs?: number;
  /** Faults that a test loads into the Hub process of the present phase. */
  readonly hub?: {
    readonly preloads?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  };
  readonly preparationHub?: (attempt: number) => LoadOptions["hub"];
  readonly onPresentStart?: () => void;
  readonly onSignupDeadline?: (program: Program) => Promise<void> | void;
  readonly signal?: AbortSignal;
  readonly walkSettleMs?: number | undefined;
}

class SignupDeadlineError extends HubFixtureError {}
export class WalkTimeout extends HubFixtureError {}

/** The figures that a run records and holds to no limit. */
export interface Costs {
  /** From an edit at the source to the read that told the Hub of it. */
  readonly sourceDelayMs: { readonly p50: number; readonly p95: number };
  /** From that read to the first reply that showed it on a page. */
  readonly applyToPageMs: { readonly p50: number; readonly p95: number };
  readonly sourceCalls: Readonly<Record<string, number>>;
  readonly storageBytes: number;
  /** The rows that the program logged, one JSON line for each. */
  readonly logBytes: number;
  readonly trimmedReports: number;
  /** Renewals answered `deadline-passed`, told apart from refused leases. */
  readonly lateRenewals: number;
}

export interface Measured {
  readonly times: Times;
  readonly counts: readonly Count[];
  readonly costs: Costs;
}

const spread = (samples: readonly number[]) => ({
  p50: Math.round(percentile(samples, 0.5)),
  p95: Math.round(percentile(samples, 0.95)),
});

const bytesOf = ({ config }: Program) =>
  ["", "-wal"].reduce((sum, suffix) => {
    const file = statSync(config.databasePath + suffix, {
      throwIfNoEntry: false,
    });
    return sum + (file?.size ?? 0);
  }, 0);

/** What the Hub keeps of the hosts' usage reports, with source and times. */
const reportsIn = ({ config }: Program) =>
  readHub(config.databasePath, (db) =>
    db
      .query<{ run: string }, []>(
        `SELECT o.run_id AS run,o.source,o.event_id,o.revision,o.occurred_ms,
           o.observed_ms,t.input_tokens,t.output_tokens
         FROM observation AS o LEFT JOIN token_line AS t
           ON t.p=o.p AND t.source=o.source AND t.event_id=o.event_id AND t.revision=o.revision
         WHERE o.run_id IS NOT NULL ORDER BY o.run_id,o.source,o.event_id,o.revision`,
      )
      .all(),
  );

/** How many deliveries the Hub keeps. A lost one would show nowhere else: the
 * next delivery of the same issue makes the Hub read all that is new. */
const deliveriesIn = ({ config }: Program) =>
  readHub(
    config.databasePath,
    (db) =>
      db
        .query<{ kept: number }, []>(
          "SELECT count(*) AS kept FROM event_record WHERE family='delivery'",
        )
        .get()?.kept ?? 0,
  );

/** Every item in turn, a few at a time. */
async function inBatches<Item, Value>(
  items: readonly Item[],
  size: number,
  each: (item: Item, at: number) => Promise<Value>,
): Promise<Value[]> {
  const done: Value[] = [];
  for (let at = 0; at < items.length; at += size)
    done.push(
      ...(await Promise.all(
        items.slice(at, at + size).map((item, n) => each(item, at + n)),
      )),
    );
  return done;
}

/** Offer the first issues of the run, and let two hosts want each. */
async function handOut(
  program: Program,
  sources: TeamSources,
  hosts: readonly LoadHost[],
  hostUrl: string,
  from: number,
) {
  const issues = hosts.map((_, at) => {
    const issue = sources.issues[from + at];
    if (!issue) throw new HubFixtureError("fewer issues than hosts need");
    return issue;
  });
  await Promise.all(hosts.map((host) => host.offerSlots(hostUrl)));
  const orders = await inBatches(issues, 5, ({ repository, number }) =>
    administer<{ workId: string }>(program, "dispatch", {
      issue: `${repository.slug}#${number}`,
    }),
  );
  return await claimEach(
    hosts,
    hostUrl,
    orders.map(({ workId }) => workId),
  );
}

/** Each holder says what its attempt used, and says it again on a new
 * connection, as after a lost answer. Returns how many answers were not 200. */
async function reportTwice(
  program: Program,
  hostUrl: string,
  claims: Claims,
  reported = new Set<string>(),
) {
  const atMs = program.clock.now();
  const sent = claims.flatMap(({ holder }) => holder ?? []);
  const say = () =>
    inBatches(sent, REPORTS_AT_ONCE, ({ host, lease }) => {
      reported.add(lease.leaseId);
      return host.report(hostUrl, usageReport(lease, atMs));
    });
  const first = await say();
  const kept = reportsIn(program);
  const again = await say();
  return {
    refused: [...first, ...again].filter(({ status }) => status !== 200).length,
    changed:
      JSON.stringify(reportsIn(program)) === JSON.stringify(kept) ? 0 : 1,
  };
}

const heldBy = (claims: Claims) =>
  claims.filter(({ granted }) => granted === 1).length;

/** A month ago: the hosts join, work, and report what is to be trimmed now. */
async function past(
  program: Program,
  sources: TeamSources,
  profile: Profile,
  opt: LoadOptions,
  n: number,
) {
  const { clock, serve } = program;
  const hosts: LoadHost[] = [];
  let claims: Claims = [];
  const hub = opt.preparationHub?.(n);
  const start = {
    ...sources.start,
    preload: [sources.start.preload, ...(hub?.preloads ?? [])],
    env: { ...sources.start.env, ...hub?.env },
  };
  await serve(async ({ host }) => {
    const slugs = sources.repositories.map(({ slug }) => slug);
    for (let at = 0; at < profile.hosts; at += 1) {
      if (at > 0 && at % JOINS_PER_HOUR === 0)
        clock.set(-PAST_MS + (at / JOINS_PER_HOUR) * HOUR);
      const name = `host-${String(at + 1).padStart(2, "0")}`;
      try {
        hosts.push(await joinHost(program, host, name, slugs));
      } catch (e) {
        if (e instanceof HubRefusal && e.code === "deadline-passed") {
          await opt.onSignupDeadline?.(program);
          throw new SignupDeadlineError(e.message);
        }
        throw e;
      }
    }
    if (!(await copied(program, sources, profile)))
      throw new HubFixtureError(
        "the Hub did not read every issue at its start",
      );
    claims = await handOut(program, sources, hosts, host, 0);
    const { refused } = await reportTwice(program, host, claims);
    // Without them the run could not tell whether anything was pruned.
    if (refused > 0 || reportsIn(program).length !== hosts.length)
      throw new HubFixtureError("the Hub does not have every old report");
  }, start);
  return { hosts, held: heldBy(claims) };
}

const openTitles = ({ config }: Program) =>
  readHub(config.databasePath, (db) =>
    db
      .query<{ title: string }, []>(
        "SELECT title FROM source_item WHERE source_kind='issue'",
      )
      .all()
      .map(({ title }) => title),
  );

const inOrder = (titles: readonly string[]) =>
  titles.toSorted((a, b) => a.localeCompare(b)).join("\n");

/** Whether the Hub's copy came to have every issue as its source has it. */
async function copied(
  program: Program,
  sources: TeamSources,
  { copiedWithinSeconds }: Profile,
  signal?: AbortSignal,
): Promise<boolean> {
  const wanted = inOrder(sources.titles());
  const end = performance.now() + copiedWithinSeconds * 1_000;
  while (inOrder(openTitles(program)) !== wanted) {
    if (signal?.aborted || performance.now() > end) return false;
    await Bun.sleep(100);
  }
  return true;
}

/** One delivery after another at an even pace, whatever the answers take. */
async function burst(
  webhooks: string,
  sources: TeamSources,
  { burstSeconds, deliveriesPerSecond }: Profile,
  over: AbortSignal,
) {
  const began = performance.now();
  const changes: Change[] = [];
  const sent: Promise<{ status: number; ms: number }>[] = [];
  for (let at = 0; at < burstSeconds * deliveriesPerSecond; at += 1) {
    const due = began + (at * 1_000) / deliveriesPerSecond;
    await Bun.sleep(Math.max(0, due - performance.now()));
    over.throwIfAborted();
    const { change, delivery } = sources.edit(at);
    changes.push(change);
    sent.push(
      sendRequest(new URL(webhooks), {
        path: "/webhooks/github",
        ...delivery,
        deadlineMs: DELIVERY_ENDS_MS,
        signal: over,
      }).then(
        ({ status }) => ({ status, ms: performance.now() - change.madeAt }),
        // No answer is one the Hub did not record, at the time it took.
        () => ({ status: 0, ms: performance.now() - change.madeAt }),
      ),
    );
  }
  return { changes, answers: await Promise.all(sent) };
}

/** One promise for each lease's first renewal answer, whatever the answer. A
 * run reports its usage only after them, so that a late renewal still counts. */
export function firstRenewals(
  leaseIds: readonly string[],
  withinMs = FIRST_RENEWALS_WITHIN_MS,
) {
  const each = new Map<string, () => void>();
  const all = Promise.all(
    leaseIds.map((leaseId) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      each.set(leaseId, resolve);
      return promise;
    }),
  );
  return {
    answered: (leaseId: string) => each.get(leaseId)?.(),
    /** Every first answer, the bound or the end of the run, whichever comes
     * first: a missing answer then shows in the counts. */
    async awaited(over: AbortSignal) {
      const { promise: ended, resolve } = Promise.withResolvers<void>();
      const end = () => resolve();
      const timer = setTimeout(end, withinMs);
      over.addEventListener("abort", end, { once: true });
      if (over.aborted) end();
      try {
        await Promise.race([all, ended]);
      } finally {
        clearTimeout(timer);
        over.removeEventListener("abort", end);
      }
    },
  };
}

/** Whom a host tells of each lease's first renewal answer, and how long the
 * first host waits before its first renewal. */
interface Renewals {
  readonly answered: (leaseId: string) => void;
  readonly holdFirstMs: number;
}

/** When the burst has been answered, and when the run is over. */
interface Ends {
  readonly calm: AbortSignal;
  readonly over: AbortSignal;
}

/** How a lease renewal answer bears on the lease. `late` says only that the
 * Hub answered after its own deadline, not that the lease was refused. */
export type RenewalOutcome = "renewed" | "late" | "ignored" | "refused";

export function renewalOf(
  answer: string,
  leaseId: string,
  reported: ReadonlySet<string>,
): RenewalOutcome {
  if (answer === "renewed") return "renewed";
  if (answer === "deadline-passed") return "late";
  if (answer === "attempt-closed" && reported.has(leaseId)) return "ignored";
  return "refused";
}

/** Each host keeps its feed open from where the last answer left it, and reads
 * and renews all it holds in between. `reported` has the leases whose work was
 * reported as over, which the Hub may then close. */
async function work(
  hostUrl: string,
  claims: Claims,
  hosts: readonly LoadHost[],
  { hostEverySeconds }: Profile,
  reported: ReadonlySet<string>,
  { calm, over }: Ends,
  { answered, holdFirstMs }: Renewals,
) {
  const everyMs = hostEverySeconds * 1_000;
  const timed = async <Value>(ask: () => Promise<Value>) => {
    const inBurst = !calm.aborted;
    const began = performance.now();
    const answer = await ask();
    if (inBurst) times.push(performance.now() - began);
    return answer;
  };
  const times: number[] = [];
  const renewed = new Set<string>();
  const refusals: string[] = [];
  let late = 0;
  const drop = (e: unknown) => {
    if (!over.aborted) throw e;
  };
  const all = (ps: Promise<void>[]) =>
    Promise.all(ps.map((p) => p.catch(drop)));
  await all(
    hosts.map(async (host, at) => {
      const leases = claims.flatMap(({ holder }) =>
        holder?.host === host ? [holder.lease] : [],
      );
      await Bun.sleep((at * everyMs) / hosts.length);
      let { cursor } = await host.feed(hostUrl, null, 0);
      if (at === 0) await Bun.sleep(holdFirstMs);
      while (!over.aborted) {
        const began = performance.now();
        const from = cursor;
        ({ cursor } = await timed(() => host.feed(hostUrl, from, 0)));
        for (const lease of leases) {
          const answer = await timed(() => host.renew(hostUrl, lease));
          const outcome = renewalOf(answer, lease.leaseId, reported);
          // A late answer says nothing of the lease: the reports wait on.
          if (outcome !== "late") answered(lease.leaseId);
          if (outcome === "renewed") renewed.add(lease.leaseId);
          else if (outcome === "late") late += 1;
          else if (outcome === "refused") refusals.push(answer);
        }
        const left = everyMs - (performance.now() - began);
        ({ cursor } = await host.feed(
          hostUrl,
          cursor,
          Math.round(Math.max(0, left)),
        ));
        // News ends a hold early, and the host still keeps to its pace.
        await Bun.sleep(Math.max(0, everyMs - (performance.now() - began)));
      }
    }),
  );
  return { times, renewed, refusals, late };
}

/** Take one repository from a person. Returns when that was done. */
async function narrow(
  program: Program,
  sources: TeamSources,
  { viewer }: Page,
  hidden: string,
) {
  const slugs = sources.repositories.map(({ slug }) => slug);
  await allow(
    program,
    viewer,
    slugs.filter((slug) => slug !== hidden),
  );
  return performance.now();
}

/** Where an edit spent its time before a page showed it. A change that a later
 * one of the same issue overtook was never read, and counts nowhere. */
function delays(
  changes: readonly Change[],
  sources: TeamSources,
  logs: readonly PageLog[],
) {
  const source: number[] = [];
  const page: number[] = [];
  for (const { title, madeAt } of changes) {
    const readAt = sources.readAt.get(title);
    if (readAt === undefined) continue;
    source.push(readAt - madeAt);
    const shown = logs.flatMap(({ shownAt }) => shownAt.get(title) ?? []);
    if (shown.length > 0) page.push(Math.min(...shown) - readAt);
  }
  return { sourceDelayMs: spread(source), applyToPageMs: spread(page) };
}

async function present(
  program: Program,
  sources: TeamSources,
  profile: Profile,
  { hosts, held }: Awaited<ReturnType<typeof past>>,
  options: LoadOptions,
): Promise<Measured> {
  const before = reportsIn(program).length;
  const storedBefore = bytesOf(program);
  let measured: Omit<Measured, "costs"> | undefined;
  let costs:
    | Omit<Costs, "logBytes" | "trimmedReports" | "lateRenewals">
    | undefined;
  let lateRenewals = 0;
  let fresh: Set<string> | undefined;

  async function walk({ feed, host, webhooks }: Listeners) {
    const startedAt = performance.now();
    const slugs = sources.repositories.map(({ slug }) => slug);
    const claims = await handOut(program, sources, hosts, host, hosts.length);
    const worked = claims.map(({ holder }, at) => ({
      held: holder !== undefined,
      slug: sources.issues[hosts.length + at]?.repository.slug ?? "",
    }));
    // One with work in it, so that the totals have something to leave out.
    const hidden = worked[0]?.slug ?? "";
    const pages = await inBatches(
      Array.from({ length: profile.pages }, (_, at) => `person-${at + 1}`),
      1,
      (name) => openPage(program, name, slugs),
    );
    const burstMs = profile.burstSeconds * 1_000;
    if (profile.prunes)
      await Bun.sleep(
        Math.max(
          0,
          UPKEEP_AFTER_MS - burstMs / 2 - (performance.now() - startedAt),
        ),
      );
    sources.calls.clear();
    const reported = new Set<string>();
    const over = new AbortController();
    options.signal?.addEventListener("abort", () => over.abort(), {
      once: true,
      signal: over.signal,
    });
    if (options.signal?.aborted) over.abort();
    const calm = new AbortController();
    const ends = { calm: calm.signal, over: over.signal };
    const watching = Promise.all(
      pages.map((page) => watch(feed, page, RELOAD_EVERY_MS, ends)),
    );
    const renewals = firstRenewals(
      claims.flatMap(({ holder }) => (holder ? [holder.lease.leaseId] : [])),
    );
    const working = work(host, claims, hosts, profile, reported, ends, {
      answered: renewals.answered,
      holdFirstMs: options.holdFirstRenewalMs ?? 0,
    });
    const running = Promise.all([watching, working]);
    const at = async <Value>(ms: number, then: () => Promise<Value>) => {
      await Bun.sleep(ms);
      over.signal.throwIfAborted();
      return await then();
    };
    const playing = Promise.all([
      burst(webhooks, sources, profile, over.signal).finally(() =>
        calm.abort(),
      ),
      // Each lease is renewed once before its run reports, by order, not time.
      at(burstMs / 3, async () => {
        await renewals.awaited(over.signal);
        over.signal.throwIfAborted();
        return await reportTwice(program, host, claims, reported);
      }),
      at(burstMs / 2, () => narrow(program, sources, pages[0] as Page, hidden)),
    ]);
    async function follow() {
      // A page or host that fails ends the run at once, not after the burst.
      const played = await Promise.race([
        playing,
        running.then((): never => {
          throw new HubFixtureError(
            "the pages and hosts ended before the burst",
          );
        }),
      ]);
      // A change that never arrives is missing from the full read below.
      await copied(program, sources, profile, options.signal);
      over.signal.throwIfAborted();
      const [final, left] = await Promise.all([
        readAll(feed, pages.at(-1) as Page),
        readAll(feed, pages[0] as Page),
        Bun.sleep(1_000),
      ]);
      return { played, final, left };
    }
    let followed: Awaited<ReturnType<typeof follow>>;
    try {
      followed = await follow();
    } finally {
      over.abort();
      await Promise.allSettled([playing, running]);
    }
    const { played, final, left } = followed;
    const [{ changes, answers }, usage, narrowedAt] = played;
    const [logs, { times: hostReads, renewed, refusals, late }] = await running;
    lateRenewals = late;

    fresh = new Set(
      claims.flatMap(({ holder }) =>
        holder ? [`run:${holder.lease.leaseId}`] : [],
      ),
    );
    const rows = reportsIn(program).filter(({ run }) => fresh?.has(run));
    const leaked = [
      left.text,
      ...(logs[0]?.replies ?? [])
        .filter(
          ({ askedAt, at }) =>
            askedAt > narrowedAt || at > narrowedAt + UNDER_WAY_MS,
        )
        .map(({ text }) => text),
    ].filter((text) => text.includes(hidden));
    const list = await administer<{ status: string }[]>(program, "hosts");
    const latest = sources.titles();
    measured = {
      times: {
        acknowledgements: answers.map(({ ms }) => ms),
        snapshots: logs.flatMap(({ snapshots }) => snapshots),
        hostReads,
      },
      counts: [
        {
          what: "deliveries the Hub did not answer as recorded",
          expected: 0,
          found: answers.filter(({ status }) => status !== 202).length,
        },
        {
          what: "deliveries the Hub keeps",
          expected: changes.length,
          found: deliveriesIn(program),
        },
        {
          what: "issues whose last change a full read of Work does not show",
          expected: 0,
          found: latest.filter((title) => !final.text.includes(title)).length,
        },
        {
          what: "offers with exactly one owner of two that asked",
          expected: 2 * hosts.length,
          found: held + heldBy(claims),
        },
        {
          what: `renewals refused (${[...new Set(refusals)].join(", ") || "none"})`,
          expected: 0,
          found: refusals.length,
        },
        {
          what: "leases that the Hub renewed",
          expected: hosts.length,
          found: renewed.size,
        },
        { what: "usage reports refused", expected: 0, found: usage.refused },
        {
          what: "rounds of repeated usage reports that changed a row",
          expected: 0,
          found: usage.changed,
        },
        {
          what: "rows of this run's usage",
          expected: hosts.length,
          found: rows.length,
        },
        {
          what: "polls of open pages that the Hub refused",
          expected: 0,
          found: logs.flatMap(({ refusals }) => refusals).length,
        },
        {
          what: "rows a narrowed person reads",
          expected: latest.length - profile.issuesEach,
          found: left.rows,
        },
        {
          what: "attempts in the Health totals of a narrowed person",
          expected: worked.filter(({ held, slug }) => held && slug !== hidden)
            .length,
          found: left.attempts,
        },
        {
          what: "attempts in the Health totals of the others",
          expected: hosts.length,
          found: final.attempts,
        },
        {
          what: "replies that name the repository taken from a person",
          expected: 0,
          found: leaked.length,
        },
        {
          what: "active host enrollments",
          expected: hosts.length,
          found: list.filter((h) => h.status === "active").length,
        },
        {
          what: `source queries that nothing answers (${[...sources.unanswered].join(", ") || "none"})`,
          expected: 0,
          found: sources.unanswered.size,
        },
      ],
    };
    costs = {
      ...delays(changes, sources, logs),
      sourceCalls: Object.fromEntries(sources.calls),
      storageBytes: bytesOf(program) - storedBefore,
    };
  }

  options.onPresentStart?.();
  const s = options.signal;
  const runWalk = async (l: Listeners) => {
    if (!s) return await walk(l);
    if (s.aborted) throw s.reason;
    const ms = options.walkSettleMs ?? WALK_SETTLE_MS;
    let t: ReturnType<typeof setTimeout> | undefined;
    const stop = new AbortController();
    const cap = new Promise<void>((r) => {
      const arm = () => {
        t = setTimeout(r, ms);
      };
      s.addEventListener("abort", arm, { once: true, signal: stop.signal });
    });
    const done = Promise.allSettled([withWalk(s, () => walk(l))]);
    const out = await Promise.race([done, cap]);
    stop.abort();
    clearTimeout(t);
    if (s.aborted) {
      if (out) throw s.reason;
      const m = s.reason instanceof Error ? s.reason.message : String(s.reason);
      throw new WalkTimeout(`${m}; walk did not end within ${ms} ms`);
    }
    if (out?.[0]?.status === "rejected") throw out[0].reason;
  };
  const rows = await program.serve(runWalk, {
    ...sources.start,
    preload: [sources.start.preload, ...(options.hub?.preloads ?? [])],
    env: { ...sources.start.env, ...options.hub?.env },
  });
  if (!measured || !costs)
    throw new HubFixtureError("the run measured nothing");
  const left = reportsIn(program).filter(({ run }) => !fresh?.has(run)).length;
  return {
    times: measured.times,
    counts: [
      ...measured.counts,
      {
        what: "reports kept past their time",
        expected: profile.prunes ? 0 : before,
        found: left,
      },
    ],
    costs: {
      ...costs,
      logBytes: rows.reduce(
        (sum, row) => sum + Buffer.byteLength(JSON.stringify(row)) + 1,
        0,
      ),
      trimmedReports: before - left,
      lateRenewals,
    },
  };
}

async function runOnce(profile: Profile, opt: LoadOptions, n: number) {
  opt.signal?.throwIfAborted();
  let measured: Measured | undefined;
  await withProgram(async (program) => {
    const { clock, run, serve } = program;
    clock.set(-PAST_MS - HOLD_MS);
    await using sources = await openTeamSources(program, profile);
    run("provision", sources.overrides);
    // One start and stop, so that the hold on a new Hub is over.
    await serve(() => Promise.resolve(), sources.start);
    clock.set(-PAST_MS);
    const earlier = await past(program, sources, profile, opt, n);
    clock.set(0);
    measured = await present(program, sources, profile, earlier, opt);
  });
  if (!measured) throw new HubFixtureError("the run measured nothing");
  return measured;
}

/** Run one load, restarting once in a fresh fixture on a sign-up deadline. */
export async function runLoad(profile: Profile, options: LoadOptions = {}) {
  for (let n = 1; ; n += 1) {
    try {
      return await runOnce(profile, options, n);
    } catch (e) {
      if (!(e instanceof SignupDeadlineError)) throw e;
      if (n === 2)
        throw new HubFixtureError(`sign-up deadline twice: ${e.message}`);
    }
  }
}
