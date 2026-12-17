/**
 * Copies what a study's runs recorded from the attempts store into the
 * findings store: that a case was begun and what was set aside for it, and
 * then what it came to. Each is a fact with the attempt's own times, so
 * copying twice changes nothing and an interrupted copy is taken up again.
 */
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { currentMs, isoFromMs } from "../../../plugin/shared/time.ts";
import {
  type Arm,
  type Attempt,
  type Attempts,
  findAttempt,
  mayStillEnd,
} from "../spend.ts";
import type { SettlementRecord } from "../store/records.ts";
import type { Store, StoreCode } from "../store/store.ts";
import { settledReport } from "./pairs.ts";
import type { Sealed, SealedStudy } from "./seal.ts";

/** One arm of one case, as every record of it names it. */
interface About {
  study: string;
  instance: string;
  case: string;
  arm: Arm;
}

/** The longest time the store takes for one attempt. */
const DAY_MS = 86_400_000;

type Settled = Outcome<{ reportDigest?: string | null }, StoreCode>;

/** What stands in the store for an attempt whose response was erased from the attempts store. */
function erased(
  store: Store,
  about: About,
): Outcome<string | null, "unrecorded"> {
  const found = settledReport(
    store.facts(currentMs()),
    about.study,
    { instance: about.instance, case: about.case },
    about.arm,
  );
  return found === undefined
    ? failed(
        "unrecorded",
        `${about.instance}/${about.case}, ${about.arm}: its response was erased before it was settled into the store`,
      )
    : ok(found.reportDigest);
}

/** Put a settlement into the store. A charge that became known later than its attempt ended is a fact of its own. */
function settle(store: Store, record: SettlementRecord): Settled {
  const kept = store.record(record);
  if (
    kept.ok ||
    kept.failure.code !== "conflict" ||
    record.chargeMicroUsd === null
  )
    return kept;
  const { study, instance, case: name, arm, number, finishedAt } = record;
  const first = store.record({ ...record, chargeMicroUsd: null });
  if (!first.ok) return first;
  const reconciled = store.record({
    version: 1,
    type: "reconciliation",
    study,
    instance,
    case: name,
    arm,
    number,
    at: finishedAt,
    chargeMicroUsd: record.chargeMicroUsd,
  });
  return reconciled.ok ? first : reconciled;
}

/** Why a pair is settled without this report, when that is known before the store sees it; `null` when it can be settled whole. */
function withoutReport(
  { arm }: About,
  { response, reason }: Attempt,
  checkReportDigest: string | null,
): string | null {
  if (response === null) return reason ?? "no response was recorded";
  return arm === "judge" && checkReportDigest === null
    ? "the store holds no report of its check"
    : null;
}

/** Settle an attempt that has ended, with its report when the store takes it. */
function settleEnded(
  store: Store,
  about: About,
  made: Attempt,
  endedMs: number,
  checkReportDigest: string | null,
): Settled {
  const record = {
    version: 1,
    ...about,
    number: 1,
    type: "settlement",
    finishedAt: isoFromMs(endedMs),
    elapsedMs: Math.min(Math.max(0, endedMs - made.startedMs), DAY_MS),
    // A check asks nobody, so it costs nothing.
    chargeMicroUsd: about.arm === "check" ? 0 : made.chargedMicros,
    checkReportDigest,
  } as const;
  const without = (reason: string) =>
    settle(store, { ...record, outcome: "incomplete", reason, report: null });
  const lacking = withoutReport(about, made, checkReportDigest);
  if (lacking !== null) return without(lacking);
  const report = JSON.parse(made.response?.text ?? "null");
  const whole = {
    ...record,
    outcome: "complete",
    reason: null,
    report,
  } as const;
  const settled = settle(store, whole);
  // One report the store calls unsafe costs its own pair and not the study.
  return !settled.ok && settled.failure.code === "unsanitized"
    ? without("the store refused its words as unsafe")
    : settled;
}

/**
 * Copy one attempt; the digest of the report it settled, which the judge's
 * record names. One that has not ended is left for a later copy: it may still
 * be given back, and then it was never made. A request is paid for before its
 * answer is read, so one with neither an answer nor a reason is settled only
 * once nobody can store either (`pending`).
 */
function copyAttempt(
  store: Store,
  about: About,
  made: Attempt,
  checkReportDigest: string | null,
  pending: () => boolean,
): Outcome<string | null, StoreCode | "unrecorded"> {
  const { startedMs, endedMs, response, reason, responseDigest } = made;
  if (endedMs === null) return ok(null);
  // A response erased after it was settled is taken from the store, not settled again.
  if (response === null && reason === null && responseDigest !== null)
    return erased(store, about);
  const reserved = store.record({
    version: 1,
    ...about,
    number: 1,
    type: "reservation",
    startedAt: isoFromMs(startedMs),
    reservedMicroUsd: made.reservedMicros,
  });
  if (!reserved.ok) return reserved;
  if (response === null && reason === null && pending()) return ok(null);
  const settled = settleEnded(store, about, made, endedMs, checkReportDigest);
  return settled.ok ? ok(settled.value.reportDigest ?? null) : settled;
}

/** Copy both arms of one case. */
function copyCase(
  { store, sealed }: Pick<SealedStudy, "store" | "sealed">,
  attempts: Attempts,
  instance: string,
  name: string,
  over: boolean,
): Outcome<void, StoreCode | "unrecorded"> {
  let digest: string | null = null;
  for (const arm of ["check", "judge"] as const) {
    const key = { study: sealed.token, instance, case: name };
    const made = findAttempt(attempts, key, arm);
    if (made === null) continue;
    const about = { study: sealed.id, instance, case: name, arm };
    const copied = copyAttempt(store, about, made, digest, () =>
      mayStillEnd(attempts, made.launch, over),
    );
    if (!copied.ok)
      return failed(
        copied.failure.code,
        `${instance}/${name}, ${arm}: ${copied.failure.reason}`,
        copied.failure,
      );
    digest = copied.value;
  }
  return ok(undefined);
}

/** Every case of every run of a sealed study. */
export const casesIn = ({
  runs,
}: Sealed): { instance: string; case: string }[] =>
  runs.flatMap(({ instance, cases }) =>
    cases.map((one) => ({ instance, case: one.case })),
  );

/** Copy what `attempts` holds of the study. `over` says that this process asks for nothing of it any more. */
export function copyAttempts(
  study: Pick<SealedStudy, "store" | "sealed">,
  attempts: Attempts,
  over: boolean,
): Outcome<void, StoreCode | "unrecorded"> {
  for (const { instance, case: name } of casesIn(study.sealed)) {
    const copied = copyCase(study, attempts, instance, name, over);
    if (!copied.ok) return copied;
  }
  return ok(undefined);
}
