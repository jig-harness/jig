/** Optional CI telemetry stays separate from the control events older readers validate. */
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { redact } from "../../../../../../../plugin/shared/redact.ts";
import {
  currentIso,
  parseMs,
} from "../../../../../../../plugin/shared/time.ts";
import { fail } from "../../../../../../../plugin/shared/drive/cli.ts";
import type { StateStore } from "./store.ts";

export interface CiAction {
  at: string;
  round: number;
  action: "rerun" | "repair";
  detail: string;
}
export const diagnosisPrefix = (head: string) => `diagnosis: head ${head}: `;
export const diagnosisStartedPrefix = (head: string) =>
  `diagnose: head ${head}: `;
export const diagnosisSkippedPrefix = (head: string) =>
  `diagnose-skipped: head ${head}: `;

const PARK_TAG = /^\[park ("(?:[^"\\]|\\.)*")\] /;

/** The tag a diagnosis that handed back to a person puts before its text, naming its park. */
export const parkTag = (key: string): string =>
  `[park ${JSON.stringify(key)}] `;

const PARK_TAG_LIMIT = 300;

/**
 * Whether `key` comes back unchanged from a stored diagnosis: the telemetry
 * bound redacts and truncates the detail, so a key it would alter (an
 * email-shaped one, or one whose escaped tag is long) cannot be told apart
 * from another park once recorded.
 */
export function parkKeySurvivesStorage(key: string): boolean {
  const tag = parkTag(key);
  return (
    tag.length <= PARK_TAG_LIMIT &&
    splitParkTag(boundedCiDetail(`${tag}x`)).key === key
  );
}

/** A recorded diagnosis text split into the park it named, when it named one, and its prose. */
export function splitParkTag(text: string): {
  key: string | null;
  text: string;
} {
  const match = PARK_TAG.exec(text);
  if (match === null) return { key: null, text };
  try {
    const key: unknown = JSON.parse(match[1] ?? '""');
    return typeof key === "string"
      ? { key, text: text.slice(match[0].length) }
      : { key: null, text };
  } catch {
    return { key: null, text };
  }
}

/**
 * The park the latest recorded diagnosis, of whichever head, handed to a
 * person. The diagnosed head is not the head the drive counted last (a red
 * head can converge without a counted round), so the park is read from the
 * receipt itself; a key no longer parked selects nothing.
 */
export function latestDiagnosedPark(
  actions: readonly CiAction[],
): { key: string | null; at: string } | null {
  const last = actions.findLast(
    (a) => a.action === "repair" && a.detail.startsWith("diagnosis: head "),
  );
  if (last === undefined) return null;
  return {
    key: splitParkTag(last.detail.replace(/^diagnosis: head \S+: /, "")).key,
    at: last.at,
  };
}

/** The latest escalation at `head`: a started, recorded or skipped diagnosis. */
export function lastDiagnosisAt(
  actions: readonly CiAction[],
  head: string,
): CiAction | undefined {
  return actions.findLast(
    (a) =>
      a.action === "repair" &&
      (a.detail.startsWith(diagnosisPrefix(head)) ||
        a.detail.startsWith(diagnosisStartedPrefix(head)) ||
        a.detail.startsWith(diagnosisSkippedPrefix(head))),
  );
}

function diagnosisHead(action: CiAction): string | undefined {
  if (action.action !== "repair") return undefined;
  const match = /^diagnos(?:is|e(?:-skipped)?): head (\S+): /.exec(
    action.detail,
  );
  return match?.[1];
}

export function diagnosisDetail(
  actions: readonly CiAction[],
): string | undefined {
  return actions
    .findLast(
      (a) => a.action === "repair" && a.detail.startsWith("diagnosis: head "),
    )
    ?.detail.replace(/^diagnosis: head \S+: /, "")
    .replace(PARK_TAG, "");
}

/** Keep the latest diagnosis receipt for every head when telemetry is trimmed. */
export function retainedDiagnosis(actions: readonly CiAction[]): CiAction[] {
  const latest = new Map<string, CiAction>();
  for (const action of actions) {
    const head = diagnosisHead(action);
    if (head !== undefined) {
      latest.delete(head);
      latest.set(head, action);
    }
  }
  return [...latest.values()];
}

/**
 * `ledger` with its CI telemetry trimmed to the latest diagnosis per head, or
 * `ledger` itself when that trims nothing.
 */
export function withTelemetryCut<
  L extends { ciActions?: CiAction[]; cut: readonly string[] },
>(ledger: L): L {
  const actions = ledger.ciActions ?? [];
  const diagnosis = retainedDiagnosis(actions);
  return actions.length > diagnosis.length
    ? { ...ledger, ciActions: diagnosis, cut: [...ledger.cut, "CI telemetry"] }
    : ledger;
}

const ACTION_LIMIT = 10;
const DETAIL_LIMIT = 1024;

/** Apply the shared bound after any transformation of telemetry detail. */
export function boundedCiDetail(detail: string): string {
  return redact(detail).slice(0, DETAIL_LIMIT);
}

function isCiAction(v: unknown): v is CiAction {
  return (
    isRecord(v) &&
    typeof v.at === "string" &&
    Number.isFinite(parseMs(v.at)) &&
    Number.isSafeInteger(v.round) &&
    Number(v.round) >= 0 &&
    (v.action === "rerun" || v.action === "repair") &&
    typeof v.detail === "string" &&
    v.detail.length > 0 &&
    v.detail.length <= DETAIL_LIMIT
  );
}

/** Preserve per-head diagnosis control receipts ahead of disposable telemetry. */
export function boundedCiActions(actions: readonly CiAction[]): CiAction[] {
  const diagnoses = retainedDiagnosis(actions).slice(-ACTION_LIMIT);
  const telemetry = actions.filter(
    (action) => diagnosisHead(action) === undefined,
  );
  const telemetryAllowance = ACTION_LIMIT - diagnoses.length;
  return [
    ...diagnoses,
    ...(telemetryAllowance === 0 ? [] : telemetry.slice(-telemetryAllowance)),
  ];
}

export function isOptionalCiActions(v: unknown): boolean {
  return (
    v === undefined ||
    (Array.isArray(v) && v.length <= ACTION_LIMIT && v.every(isCiAction))
  );
}

/** Detail recorded for a landed unheld CI repair push. */
export function unheldCiRepairDetail(head: string): string {
  return `required-check-failed: pushed ${head} without the CI hold`;
}

/**
 * Append the landed unheld CI repair entry for `head` unless an identical
 * repair entry is already present, so an atomic retry inside `stamp-held`
 * after a timed-out `record-event` never duplicates it. Reports `recorded`
 * from whether the entry actually survived `boundedCiActions`, without
 * evicting retained diagnosis receipts.
 */
export function applyUnheldCiRepair(
  actions: readonly CiAction[] | undefined,
  round: number,
  head: string,
): { ciActions: CiAction[]; recorded: boolean } {
  const detail = boundedCiDetail(unheldCiRepairDetail(head));
  const existing = actions ?? [];
  const matched = existing.find(
    (a) => a.action === "repair" && a.detail === detail,
  );
  if (matched !== undefined) {
    const ciActions = boundedCiActions(existing);
    return { ciActions, recorded: ciActions.includes(matched) };
  }
  const entry: CiAction = {
    at: currentIso(),
    round,
    action: "repair",
    detail,
  };
  const ciActions = boundedCiActions([...existing, entry]);
  return { ciActions, recorded: ciActions.includes(entry) };
}

/** The CLI keeps its record-event form while writing additive telemetry. */
export async function recordCiAction(
  store: StateStore,
  cause: unknown,
): Promise<number> {
  if (typeof cause !== "string")
    fail(2, "CI action needs rerun: or repair: detail");
  const match = /^(rerun|repair): (.+)$/su.exec(cause);
  if (match === null) fail(2, "CI action needs rerun: or repair: detail");
  let retained = true;
  await store.update((s) => {
    const action = {
      at: currentIso(),
      round: s.rounds,
      action: match[1],
      detail: boundedCiDetail(match[2] ?? ""),
    };
    if (!isCiAction(action)) fail(2, "CI action needs a nonempty detail");
    const ciActions = boundedCiActions([...(s.ciActions ?? []), action]);
    retained = ciActions.includes(action);
    return {
      ...s,
      ciActions,
    };
  });
  if (!retained) {
    fail(
      1,
      `CI action could not be retained: all ${ACTION_LIMIT} ciActions slots are held by diagnosis receipts`,
    );
  }
  return 0;
}
