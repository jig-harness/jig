// Scope: whose accounts may pay for a launch, by the administrator's setting.
// The one place that decides it: hosts only follow the answer. A refusal stays
// with its attempt, so that Work and the machine's card can say what ends it.
import { sql } from "drizzle-orm/sql";
import type { EffectTarget } from "@jig/protocol/contract";
import {
  changed,
  type Decision,
  type Queries,
  storedInteger,
} from "./connection.ts";
import { accountRefusal, type SpendRefusal } from "./launch-spend.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

/** The public names of the accounts whose payers may pay for this Hub's work. */
export interface PayingAccounts {
  /** The accounts of the payer itself. */
  readonly own: ReadonlySet<string>;
  /** The accounts that start work only when none of the payer's own can. */
  readonly standIns: ReadonlySet<string>;
}

export const LAUNCH_PAYER = "launch-payer";
/** Only the administrator's settings end these refusals. */
const RETRY_MS = 3_600_000;
/** An own account may reach its limit, or be free again, at any time. */
const STAND_IN_RETRY_MS = 300_000;
/** How far a host's clock and the way of the answer may move its hour. */
const SLACK_MS = 300_000;

/** Why no agent may start on the launch's account. Without the setting every
 * account may pay. */
export function payerRefusal(
  paying: PayingAccounts | undefined,
  target: EffectTarget,
): SpendRefusal | undefined {
  if (!paying || !("workflow" in target)) return undefined;
  const { account, runner } = target.route ?? {};
  if (account === undefined)
    return accountRefusal(
      `Runner ${runner ?? "without a name"} may not start work here until the administrator gives it an account that Jig's setting payer allows`,
      RETRY_MS,
    );
  return paying.own.has(account) || paying.standIns.has(account)
    ? undefined
    : accountRefusal(
        `Account ${account} may not pay for work here until the administrator allows it in Jig's setting payer`,
        RETRY_MS,
      );
}

/** Why a stand-in waits while `own` may still start the work. */
export const standInRefusal = (account: string, own: string) =>
  accountRefusal(
    `Account ${account} only stands in, and Jig can't rule out that account ${own} can start this work`,
    STAND_IN_RETRY_MS,
  );

/** Who ends the wait when nobody brings the own account back. It stays out of
 * the refusal: hosts cut that off, and a row leaves out a sentence without room. */
export function standInStep(refusal: string | undefined): string[] {
  const own = / rule out that account (.+) can start this work$/.exec(
    refusal ?? "",
  )?.[1];
  return own
    ? [
        `If ${own} is no longer used, the administrator takes it out of Jig's setting payer.`,
      ]
    : [];
}

/** A refusal that the store keeps: a change for the writer. */
export interface KeptRefusal {
  readonly ok: true;
  readonly changed: true;
  readonly refusal: SpendRefusal;
}

/** The attempt whose launch asks who pays. */
export interface PayerAsked {
  readonly workId: string;
  readonly attempt: number;
  readonly hostId: string;
  readonly nowMs: number;
}

/** Keep the refusal with the attempt whose launch it refuses. */
export function keepRefusal(
  tx: Queries,
  refusal: SpendRefusal,
  target: EffectTarget,
  { workId, attempt, hostId, nowMs }: PayerAsked,
): KeptRefusal {
  const { reason, retryMs } = refusal;
  const runner = "workflow" in target ? target.route?.runner : undefined;
  const body = canonicalJson({
    reason,
    retryMs,
    ...(runner ? { runner } : {}),
  });
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${LAUNCH_PAYER},${workId},${attempt},${hostId},${nowMs},${body})
    ON CONFLICT(p,family,entity,revision) DO UPDATE
      SET binding=excluded.binding,occurred_ms=excluded.occurred_ms,body=excluded.body`);
  return { ...changed, refusal };
}

/** What the caller is told: a refusal that the store keeps is still one. */
export const toldRefusal = <Result extends Decision>(
  result: Result | KeptRefusal,
) =>
  "refusal" in result
    ? (result as KeptRefusal).refusal
    : (result as Exclude<Result, KeptRefusal>);

interface Wall {
  readonly provider: string;
  readonly state: string;
  readonly resetsAtMs: number | null;
}

interface PayerWall {
  readonly reason: string;
  /** Another account goes first. Without it, only the administrator ends this. */
  readonly standIn: boolean;
  /** The end that the host gave the wait. */
  readonly untilMs: number;
}

/** The runners that a host passes over because the Hub refused their account. Hosts of every version report
 * them as an account at its limit. One answer holds for all runners of the
 * account and gives them the same end, though only one of them was refused. */
export function payerWalls(
  db: Queries,
  hostId: string,
  walls: readonly Wall[],
  nowMs: number,
): ReadonlyMap<string, PayerWall> {
  const waiting = walls.flatMap(({ provider, state, resetsAtMs }) =>
    state === "exhausted" && resetsAtMs !== null && resetsAtMs > nowMs
      ? [{ provider, untilMs: resetsAtMs }]
      : [],
  );
  if (!waiting.length) return new Map();
  type Refused = Omit<PayerWall, "untilMs">;
  const refusedAt = new Map<string, Refused & { readonly lastMs: number }>();
  for (const row of db.all<{ occurred_ms: bigint; body: string }>(
    sql`SELECT occurred_ms,body FROM event_record
      WHERE p='work' AND family=${LAUNCH_PAYER} AND binding=${hostId}
        AND occurred_ms>${nowMs - RETRY_MS - SLACK_MS} ORDER BY occurred_ms,entity,revision`,
  )) {
    const { runner, reason, retryMs } = parseStoredJson(row.body) as {
      runner?: string;
      reason: string;
      retryMs: number;
    };
    const atMs = storedInteger(row.occurred_ms, "payer refusal time");
    if (runner)
      refusedAt.set(runner, {
        reason,
        standIn: retryMs === STAND_IN_RETRY_MS,
        lastMs: atMs + retryMs + SLACK_MS,
      });
  }
  const reasons = new Map<number, Refused>();
  for (const { provider, untilMs } of waiting) {
    const refused = refusedAt.get(provider);
    // A longer wait has another cause, which ends by itself.
    if (refused && untilMs <= refused.lastMs)
      reasons.set(untilMs, {
        reason: refused.reason,
        standIn: refused.standIn,
      });
  }
  return new Map(
    waiting.flatMap(({ provider, untilMs }) => {
      // Its own refusal first: two accounts can be refused at one moment.
      const own = refusedAt.get(provider);
      const refused =
        own && untilMs <= own.lastMs
          ? { reason: own.reason, standIn: own.standIn }
          : reasons.get(untilMs);
      return refused ? [[provider, { ...refused, untilMs }] as const] : [];
    }),
  );
}
