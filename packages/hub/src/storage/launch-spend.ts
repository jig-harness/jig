// Scope: the daily spend cap of a metered account across all hosts of one Hub.
// Each launch on a capped account leaves one record with its reservation. Until
// the run's whole usage is priced, it counts at the ceiling of one run, so two
// hosts can never both take the last of a day.
import { sql } from "drizzle-orm/sql";
import type { EffectTarget } from "@jig/protocol/contract";
import { type Queries, safeInteger, storedInteger } from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

/** What a model costs, in micro-dollars per million tokens. */
export interface ModelPrice {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** The cap of one account, in whole micro-dollars. */
export interface SpendCap {
  readonly dailyMicros: number;
  readonly perRunMicros: number;
  /** Where the account's day starts. */
  readonly timeZone: string;
  /** By the model a launch names. */
  readonly prices: ReadonlyMap<string, ModelPrice>;
}

/** By the public name of the account, as a launch route carries it. */
export type SpendCaps = ReadonlyMap<string, SpendCap>;

export interface SpendRefusal {
  readonly ok: false;
  readonly code: "spend-cap";
  readonly retryMs: number;
  readonly reason: string;
}

const FAMILY = "launch-spend";
const TOKENS_PER_PRICE = 1_000_000;
const DAY_MS = 86_400_000;
/** Runs under way may cost less than their ceiling and so make room. */
const ROOM_RETRY_MS = 600_000;
/** Only the owner's settings end these refusals. */
const SETTINGS_RETRY_MS = 3_600_000;

/** Input, output, cache read and cache write. */
type ByKind = readonly [number, number, number, number];

/** One line of usage: the most tokens of each kind that a report named for it,
 * and the most that they cost. */
interface LineCost {
  readonly tokens: ByKind;
  readonly micros: ByKind;
}

interface RunCost {
  /** What the lines cost together. */
  readonly micros: number;
  readonly lines: Readonly<Record<string, LineCost>>;
  /** Whether one complete and wholly priced report covers all those lines. */
  readonly whole: boolean;
}

interface SpendRecord {
  readonly version: 1;
  readonly workId: string;
  readonly attempt: number;
  readonly perRunMicros: number;
  readonly runs: Readonly<Record<string, RunCost>>;
}

interface Reported {
  readonly workId: string;
  readonly attempt: number;
  readonly usage?:
    | {
        readonly tokenBreakdown: readonly {
          readonly provider: string;
          readonly model: string;
          readonly stage?: string;
          readonly startedAtMs: number;
          readonly sourceEventId?: string;
          readonly inputTokens: number;
          readonly outputTokens: number;
          readonly cacheReadTokens?: number;
          readonly cacheWriteTokens?: number;
        }[];
      }
    | undefined;
  readonly runEvidence?:
    | { readonly runId: string; readonly coverage: string }
    | undefined;
}

function priceOf(
  { prices }: SpendCap,
  model: string,
  provider?: string,
): ModelPrice | undefined {
  const [name = model] = model.split("#");
  return (
    prices.get(model) ??
    prices.get(name) ??
    (provider === undefined ? undefined : prices.get(`${provider}/${name}`))
  );
}

/** The start of the account's day at `nowMs`, and of its next one. */
function dayOf(nowMs: number, timeZone: string) {
  const start = Temporal.Instant.fromEpochMilliseconds(nowMs)
    .toZonedDateTimeISO(timeZone)
    .startOfDay();
  return {
    startMs: start.epochMilliseconds,
    nextMs: start.add({ days: 1 }).startOfDay().epochMilliseconds,
  };
}

/** What a launch costs its day. Only a whole price replaces the ceiling. */
function costOf({ perRunMicros, runs }: SpendRecord): number {
  const reported = Object.values(runs);
  const micros = reported.reduce((sum, run) => sum + run.micros, 0);
  return reported.length > 0 && reported.every(({ whole }) => whole)
    ? micros
    : Math.max(perRunMicros, micros);
}

interface StoredLaunch {
  /** None when the account had no cap at the launch and nothing was reported. */
  readonly body: string | null;
  readonly status: string;
  readonly expires: bigint;
  readonly fenced: bigint;
  readonly absent: bigint;
}

/** Whether no agent can have run on this launch. */
function neverRan(launch: StoredLaunch, nowMs: number): boolean {
  switch (launch.status) {
    case "abandoned":
    case "definite-refusal":
      return true;
    case "reserved":
      return Number(launch.expires) <= nowMs;
    case "confirmed-absent":
      return launch.fenced !== 1n;
    case "operator-resolved":
      return launch.absent === 1n;
    default:
      return false;
  }
}

/** A launch that may still cost something. */
const UNDER_WAY = new Set([
  "reserved",
  "possibly-started",
  "running",
  "escalated",
]);
const underWay = sql.raw(
  `e.status IN (${[...UNDER_WAY].map((status) => `'${status}'`).join(",")})`,
);
/** When the launch's worker was gone, by whoever proved it. */
const goneAt = sql.raw(`CAST(COALESCE(
  json_extract(e.evidence,'$.appliedProof.exitedAtMs'),
  json_extract(e.evidence,'$.absenceEvidence.terminalExitObservedAtMs'),
  json_extract(e.evidence,'$.operatorDecision.resolvedAtMs')) AS INTEGER)`);

const launchAccount = sql.raw("json_extract(e.target_body,'$.route.account')");

const emptyRecord = (
  { perRunMicros }: SpendCap,
  workId: string,
  attempt: number,
): SpendRecord => ({ version: 1, workId, attempt, perRunMicros, runs: {} });

function keep(
  tx: Queries,
  reservationId: string,
  account: string,
  atMs: number,
  record: SpendRecord,
) {
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${FAMILY},${reservationId},1,${account},${atMs},${canonicalJson(record)})
    ON CONFLICT(p,family,entity,revision) DO UPDATE SET body=excluded.body`);
}

/** What the launches of `account` cost the day that began at `startMs`, apart
 * by whether the amount can still change. A run that goes on past midnight
 * counts on both days, and one that nothing settled counts however old it is. */
function spentSince(
  tx: Queries,
  account: string,
  cap: SpendCap,
  startMs: number,
  nowMs: number,
) {
  const rows = tx.all<StoredLaunch>(
    sql`SELECT s.body,e.status,e.expires_ms AS expires,
      CASE WHEN json_extract(e.evidence,'$.absenceEvidence.kind')='runtime-fence' THEN 1 ELSE 0 END AS fenced,
      CASE WHEN json_extract(e.evidence,'$.operatorDecision.decision')='absent' THEN 1 ELSE 0 END AS absent
      FROM effect AS e LEFT JOIN event_record AS s
        ON s.p=e.p AND s.family=${FAMILY} AND s.entity=e.reservation
      WHERE e.p='work' AND e.effect_kind='launch'
        AND (${underWay} OR COALESCE(e.consumed_ms,e.expires_ms)>=${startMs}
          OR ${goneAt}>=${startMs})
        AND ${launchAccount}=${account}`,
  );
  let settled = 0;
  let open = 0;
  for (const row of rows) {
    if (neverRan(row, nowMs)) continue;
    const cost =
      row.body === null
        ? cap.perRunMicros
        : costOf(parseStoredJson(row.body) as SpendRecord);
    if (UNDER_WAY.has(row.status)) open += cost;
    else settled += cost;
  }
  return { settled, open };
}

/** Tell the host to pass the account over for a while, and why. */
export const accountRefusal = (
  reason: string,
  retryMs: number,
): SpendRefusal => ({
  ok: false,
  code: "spend-cap",
  retryMs: Math.min(Math.max(1, Math.ceil(retryMs)), DAY_MS),
  reason,
});

/** Take the ceiling of one run from the account's day, together with the
 * launch's reservation, or say why the launch must wait. Runs under way go on:
 * only a new launch is refused. */
export function reserveSpend(
  tx: Queries,
  caps: SpendCaps,
  launch: {
    readonly reservationId: string;
    readonly workId: string;
    readonly attempt: number;
    readonly target: EffectTarget;
    readonly nowMs: number;
  },
): SpendRefusal | undefined {
  const { reservationId, workId, attempt, target, nowMs } = launch;
  if (!("workflow" in target)) return undefined;
  const { account, metered } = target.route ?? {};
  const cap = account === undefined ? undefined : caps.get(account);
  if (account === undefined || !cap)
    return metered
      ? accountRefusal(
          "The Hub has no spend cap for this metered account",
          SETTINGS_RETRY_MS,
        )
      : undefined;
  if (!priceOf(cap, target.model))
    return accountRefusal(
      "The account's spend cap has no price for this model",
      SETTINGS_RETRY_MS,
    );
  const day = dayOf(nowMs, cap.timeZone);
  const { settled, open } = spentSince(tx, account, cap, day.startMs, nowMs);
  const room = cap.dailyMicros - cap.perRunMicros;
  if (settled + open > room)
    return accountRefusal(
      "The account has reached its daily spend cap",
      settled > room
        ? day.nextMs - nowMs
        : Math.min(ROOM_RETRY_MS, day.nextMs - nowMs),
    );
  keep(tx, reservationId, account, nowMs, emptyRecord(cap, workId, attempt));
  return undefined;
}

const NOTHING: ByKind = [0, 0, 0, 0];

const eachKind = (
  one: ByKind,
  other: ByKind,
  pick: (a: number, b: number) => number,
): ByKind => [
  pick(one[0], other[0]),
  pick(one[1], other[1]),
  pick(one[2], other[2]),
  pick(one[3], other[3]),
];

const plus = (a: number, b: number) => Math.min(a + b, Number.MAX_SAFE_INTEGER);

const totalOf = (lines: Iterable<LineCost>) =>
  [...lines]
    .flatMap(({ micros }) => micros)
    .reduce((sum, one) => plus(sum, one), 0);

/** What the reported tokens cost at the prices of `cap`. A line without a price
 * leaves the cost open. A report repeats a line with more tokens while its run
 * goes on; another start or event is other usage. */
function pricedRun(cap: SpendCap, result: Reported): RunCost {
  const reported = result.usage?.tokenBreakdown ?? [];
  const lines = new Map<string, LineCost>();
  let whole =
    reported.length > 0 && result.runEvidence?.coverage === "complete";
  for (const line of reported) {
    const { provider, model, stage = "", startedAtMs, sourceEventId } = line;
    const { cacheReadTokens = 0, cacheWriteTokens = 0 } = line;
    const key = canonicalJson([
      provider,
      model,
      stage,
      startedAtMs,
      sourceEventId ?? "",
    ]);
    const price = priceOf(cap, model, provider);
    if (!price) whole = false;
    const tokens: ByKind = [
      line.inputTokens,
      line.outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
    ];
    const prices: ByKind = price
      ? [price.input, price.output, price.cacheRead, price.cacheWrite]
      : NOTHING;
    const micros = eachKind(tokens, prices, (count, perMillion) =>
      Math.ceil((count * perMillion) / TOKENS_PER_PRICE),
    );
    const before = lines.get(key);
    lines.set(key, {
      tokens: eachKind(before?.tokens ?? NOTHING, tokens, plus),
      micros: eachKind(before?.micros ?? NOTHING, micros, plus),
    });
  }
  return {
    micros: totalOf(lines.values()),
    lines: Object.fromEntries(lines),
    whole,
  };
}

/** One run by two of its reports, in either order. The price is whole only when
 * a wholly priced report covers every token that the other one names. */
function merged(one: RunCost, other: RunCost | undefined): RunCost {
  if (!other) return one;
  const lines = new Map(Object.entries(one.lines));
  for (const [key, line] of Object.entries(other.lines)) {
    const before = lines.get(key) ?? line;
    lines.set(key, {
      tokens: eachKind(before.tokens, line.tokens, Math.max),
      micros: eachKind(before.micros, line.micros, Math.max),
    });
  }
  const covers = (run: RunCost) =>
    [...lines].every(([key, { tokens }]) =>
      tokens.every(
        (count, kind) => count === (run.lines[key]?.tokens[kind] ?? 0),
      ),
    );
  return {
    micros: totalOf(lines.values()),
    lines: Object.fromEntries(lines),
    whole: [one, other].some((run) => run.whole && covers(run)),
  };
}

/** Keep what a reported run cost, at the prices of now. Reports repeat and may
 * come late or out of order, so the largest amount of each line and kind stands
 * and is never added twice. */
export function recordSpend(
  tx: Queries,
  caps: SpendCaps,
  result: Reported,
): void {
  if (caps.size === 0 || !result.runEvidence) return;
  const { workId, attempt, runEvidence } = result;
  safeInteger(attempt, "reported attempt", 1);
  const rows = tx.all<{
    reservation: string;
    account: string;
    at: bigint;
    body: string | null;
  }>(
    sql`SELECT e.reservation,${launchAccount} AS account,e.consumed_ms AS at,s.body FROM effect AS e
      LEFT JOIN event_record AS s ON s.p=e.p AND s.family=${FAMILY} AND s.entity=e.reservation
      WHERE e.p='work' AND e.work_id=${workId} AND e.attempt_no=${attempt}
        AND e.effect_kind='launch' AND e.consumed_ms IS NOT NULL
        AND e.status<>'definite-refusal' AND ${launchAccount} IS NOT NULL`,
  );
  const { runId } = runEvidence;
  for (const { reservation, account, at, body } of rows) {
    const cap = caps.get(account);
    if (!cap) continue;
    const record =
      body === null
        ? emptyRecord(cap, workId, attempt)
        : (parseStoredJson(body) as SpendRecord);
    const before = Object.hasOwn(record.runs, runId)
      ? record.runs[runId]
      : undefined;
    const run = merged(pricedRun(cap, result), before);
    keep(tx, reservation, account, storedInteger(at, "launch time"), {
      ...record,
      runs: { ...record.runs, [runId]: run },
    });
  }
}
