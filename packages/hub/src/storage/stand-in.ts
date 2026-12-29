// Scope: whether an account that only stands in may start a launch: when none of
// the payer's own accounts can. It is read from the newest report of each host.
// Each own account needs a proof that it can't start. A sign that can also mean
// something else is none, and the stand-in waits.
import type {
  AccountBudget,
  DispatchProvider,
  EffectTarget,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { accountReport } from "./account-budgets.ts";
import {
  latestEvent,
  readEnrollments,
  type StoredEnrollment,
} from "./enrollment-records.ts";
import { GONE_MS, latestStatus, PRESENT_MS } from "./host-load.ts";
import type { HostStage } from "./host-stages.ts";
import {
  keepRefusal,
  type KeptRefusal,
  type PayerAsked,
  type PayingAccounts,
  payerRefusal,
  standInRefusal,
} from "./launch-payer.ts";
import { canonicalJson } from "./records.ts";
import { repoProviderPolicy } from "./repo-provider-policy.ts";

export const STAND_IN = "launch-stand-in";

const CANNOT = {
  limit: "is at its limit",
  busy: "is on a machine that can start no more work",
  job: "may not do this work",
  absent: "is on no machine that is up",
} as const;
type Why = keyof typeof CANNOT;
/** How many accounts the reason names. */
const NAMED = 2;

/** Who may start the launch, asked in the transaction that decides it. */
export type AskPayer = (
  tx: Queries,
  target: EffectTarget,
  asked: PayerAsked,
) => KeptRefusal | undefined;

type LaunchTarget = Extract<EffectTarget, { workflow: string }>;
const STAGES: Partial<Record<LaunchTarget["workflow"], HostStage>> = {
  pickup: "pickup",
  "conflict.resolve": "repair",
  "ci.repair": "repair",
  "review.respond": "review",
  "followup.execute": "followup",
};

interface Job {
  readonly repo: string;
  readonly stage: HostStage;
}

/** The repository and stage of the work, when the store names both. */
function jobOf(
  tx: Queries,
  { workflow }: LaunchTarget,
  { workId, attempt }: PayerAsked,
): Job | undefined {
  const stage = STAGES[workflow];
  const offered = first<{ repo: string | null }>(
    tx,
    sql`SELECT json_extract(s.delta,'$.repo') AS repo FROM attempt_recovery AS r
      JOIN stream_delta AS s ON s.p=r.p AND s.audience='dispatcher'
        AND json_extract(s.delta,'$.offerId')=r.offer_id
      WHERE r.p='work' AND r.work_id=${workId} AND r.attempt_no=${attempt}`,
  );
  return stage && offered?.repo
    ? { repo: offered.repo.toLowerCase(), stage }
    : undefined;
}

type Status = NonNullable<ReturnType<typeof latestStatus>>["payload"];

/** Whether an account of `provider` on this host is known not to do the job.
 * `opencode` and `other` each cover several providers of a policy. */
function barredFromJob(
  tx: Queries,
  { scope }: StoredEnrollment,
  { runnerProviderRoutes }: Status,
  provider: DispatchProvider,
  job: Job | undefined,
): boolean {
  if (!job) return false;
  if (!scope.repositories.includes(job.repo)) return true;
  if (provider === "opencode" || provider === "other") return false;
  const policy = repoProviderPolicy(tx, job.repo);
  if (Array.isArray(policy) && !policy.includes(provider)) return true;
  const route = runnerProviderRoutes?.find(
    ({ repo }) => repo.toLowerCase() === job.repo,
  );
  return route !== undefined && !route[job.stage].includes(provider);
}

/** Whether agents take every slot that the host can use. It can use none while
 * it is paused, or while every runner is at its limit or signed out. An attempt
 * that has no launch yet, or whose agent has ended or never started, may still
 * start one on the payer's own account, or give its slot back. A launch that
 * nobody knows the end of proves no agent. */
function isFull(
  tx: Queries,
  { hostId, totalSlots }: StoredEnrollment,
  { usableSlots = totalSlots }: Status,
): boolean {
  const row = first<{ agents: bigint }>(
    tx,
    sql`SELECT count(*) AS agents FROM attempt AS a
      WHERE a.p='work' AND a.host_id=${hostId} AND a.terminal IS NULL AND a.proposal IS NULL
        AND EXISTS (SELECT 1 FROM effect AS e WHERE e.p=a.p AND e.work_id=a.work_id
          AND e.attempt_no=a.attempt_no AND e.effect_kind='launch' AND e.status IN ('possibly-started','running'))`,
  );
  const agents = storedInteger(row?.agents, "running agents");
  return Math.min(totalSlots, usableSlots) <= agents;
}

/** What is asked of every account of every host. */
interface Question extends PayerAsked {
  readonly tx: Queries;
  readonly job: Job | undefined;
}

/** Why the account can't start the job on this host, or null when it could.
 * `noReading` proves nothing: "sign-in-ended" may be the sign-in that only reads
 * the usage, or an old word after a new sign-in. */
function whyNot(
  { tx, job, nowMs }: Question,
  host: StoredEnrollment,
  status: Status,
  full: boolean,
  { limitUntilMs, provider }: AccountBudget,
): Why | null {
  if (limitUntilMs !== null && limitUntilMs > nowMs) return "limit";
  if (barredFromJob(tx, host, status, provider, job)) return "job";
  return full ? "busy" : null;
}

/** `whyNot` by the name of each account that the host reports. Undefined when
 * the host may be up and says nothing new of its accounts. */
function accountsOn(
  question: Question,
  host: StoredEnrollment,
  hasGone: (hostId: string) => boolean,
): ReadonlyMap<string, Why | null> | undefined {
  const { tx, hostId: askingHost, nowMs } = question;
  const { hostId, boot } = host;
  const status = latestStatus(tx, host);
  const ageMs = nowMs - (status?.receivedAtMs ?? -Infinity);
  const budgets = status?.payload.accountBudgets;
  // A host that just joined, or started again, may not have asked yet.
  const joined = latestEvent(tx, "enrollment", hostId)?.occurredAtMs ?? nowMs;
  const silentMs = Math.min(ageMs, nowMs - joined);
  if (hostId !== askingHost && silentMs >= GONE_MS && hasGone(hostId))
    return new Map(budgets?.map(({ name }) => [name, "absent"]));
  // A report from later than now is one from before the clock went back.
  if (!status || !budgets || ageMs < 0 || ageMs >= PRESENT_MS) return undefined;
  const { payload } = status;
  // The asking host's slot is taken by the very work that asks.
  const full = hostId !== askingHost && isFull(tx, host, payload);
  const reported = accountReport(tx, hostId, boot, nowMs)?.accounts ?? [];
  const accounts = new Map<string, Why | null>();
  // Two sign-ins may carry one name: either of them could start.
  for (const budget of reported)
    if (accounts.get(budget.name) !== null)
      accounts.set(budget.name, whyNot(question, host, payload, full, budget));
  return accounts;
}

/** Why each own account can't start the job, or the first one that could. One
 * that no host names could: its name may be wrong somewhere. */
function ownAccounts(
  question: Question,
  own: ReadonlySet<string>,
  hasGone: (hostId: string) => boolean,
): string | ReadonlyMap<string, Why> {
  const [anyOwn = "of the payer"] = own;
  const causes = new Map<string, Why>();
  const hosts = readEnrollments(question.tx).filter(
    ({ role, status }) => role === "dispatcher" && status === "active",
  );
  if (!hosts.some(({ hostId }) => hostId === question.hostId)) return anyOwn;
  const reports = hosts.map((host) => accountsOn(question, host, hasGone));
  for (const account of own) {
    const signs = reports.map((report) =>
      report ? report.get(account) : null,
    );
    const proofs = signs.filter((why) => why !== undefined);
    const why = proofs.find((each) => each !== "absent") ?? proofs[0];
    if (!why || proofs.includes(null)) return account;
    causes.set(account, why);
  }
  return causes;
}

const reasonOf = (account: string, causes: ReadonlyMap<string, Why>) => {
  const named = [...causes].map(([own, why]) => `${own} ${CANNOT[why]}`);
  const more = named.length - NAMED;
  return `Account ${account} stands in, as none of the payer's own accounts can start this work: ${named.slice(0, NAMED).join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
};

/** The decision for every launch, or undefined on a Hub without the setting. */
export function payerCheck(
  paying: PayingAccounts | undefined,
  hasGone: (hostId: string) => boolean,
): AskPayer | undefined {
  if (!paying) return undefined;
  return (tx, target, asked) => {
    const refusal = payerRefusal(paying, target);
    if (refusal) return keepRefusal(tx, refusal, target, asked);
    if (!("workflow" in target)) return undefined;
    const account = target.route?.account;
    if (account === undefined || paying.own.has(account)) return undefined;
    const question = { ...asked, tx, job: jobOf(tx, target, asked) };
    const causes = ownAccounts(question, paying.own, hasGone);
    if (typeof causes === "string")
      return keepRefusal(tx, standInRefusal(account, causes), target, asked);
    const { workId, attempt, hostId, nowMs } = asked;
    const body = canonicalJson({ reason: reasonOf(account, causes) });
    tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      VALUES ('work',${STAND_IN},${workId},${attempt},${hostId},${nowMs},${body})
      ON CONFLICT(p,family,entity,revision) DO UPDATE
        SET occurred_ms=excluded.occurred_ms,body=excluded.body`);
    return undefined;
  };
}
