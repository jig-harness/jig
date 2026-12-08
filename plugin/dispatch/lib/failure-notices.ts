/**
 * The failure ledger's notifications (`failures.ts`), planned with each
 * repository's notifications from the rows earlier ticks wrote: a row whose
 * failures in a row reached `failures.notify_after` is one cause, keyed by
 * the row and the time its failures began, so one run of failures is one
 * cause, sent once and then on `dispatch.renotify_after`, and a later run is
 * a new one. The cause leaves the plan with its row, a success or its action
 * leaving the plan, and its suppression record goes the way every notice's
 * does.
 *
 * Only the host that owns a repository notifies for it, as for every cause.
 * An action's row is notified at its own repository. A repository's turn
 * and the tick as a whole are this host's, and may fail where nothing about
 * the repository can be told there, so their rows are notified at one
 * repository, the host's home: the first the machine file lists that this
 * host owns with `notify` enabled and whose own turn is not failing, else
 * the first it owns with `notify`. A failure of the host's own has one
 * identity wherever it is told: its notice key carries `host`, not the
 * destination's slug, and a delivery at any repository suppresses it at the
 * others (`hostNoticeKeys`).
 *
 * Under `failures.group: cause`, the default, the host's rows are told by
 * their cause (`failure-groups.ts`): one notice per cause, naming every
 * scope it fails and since when, so one fault is not told once for each
 * repository and tick scope it touches. `failures.group: scope` tells each
 * row on its own. Either way each row counts and clears as its own.
 */
import { resolve } from "node:path";
import { stateRoot } from "../receipts.ts";
import { createKey } from "./actions/label-create.ts";
import {
  type FailureRow,
  type FailureSettings,
  escalates,
  isActionKind,
  readFailures,
} from "./failures.ts";
import { failureSettings, type MachineConfig } from "./machine-config.ts";
import {
  byCause,
  CAUSE_WORDS,
  earliest,
  type RowCause,
  standingHostRows,
} from "./failure-groups.ts";
import { failingNotice } from "./notices.ts";
import { type AccountWeights, skippedAccountNames } from "./local-weights.ts";
import {
  sharedAccountQuotaActions,
  standingSharedAccountQuotaKeys,
} from "./shared-account-needs.ts";
import type { TickContext } from "./tick-context.ts";
import type { OpenedRepo } from "./tick-observe.ts";
import type { Action, FailureCause, NotifyCause, RecordName } from "./types.ts";
import { isoFromMs } from "../../shared/time.ts";

const FAILURE_CAUSES: ReadonlySet<NotifyCause> = new Set<FailureCause>([
  "action-failing",
  "repository-failing",
  "ticks-failing",
  "host-failing",
]);

export function isFailureCause(cause: NotifyCause): cause is FailureCause {
  return FAILURE_CAUSES.has(cause);
}

/** Text that ends as a sentence does. */
function sentence(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

function times(n: number): string {
  return n === 1 ? "once" : `${n} times`;
}

/** What the key of a label's create starts with (`actions/label-create.ts`). */
const CREATE = createKey("");

/** What a row's action does, in words, and the record that wants it. */
function actionOf(row: FailureRow): { what: string; record: RecordName } {
  switch (row.kind) {
    case "label":
      return {
        what: row.key.startsWith(CREATE)
          ? `Creating the dispatch label ${row.key.slice(CREATE.length)} in ${row.target}`
          : `Writing the dispatch labels of ${row.target}`,
        record: "forge",
      };
    case "notice":
      return {
        what: `Delivering the notice ${row.key.replace(/^notice /, "")}`,
        record: "runtime",
      };
    case "nudge":
      return {
        what: `Nudging the waiting session of ${row.target}`,
        record: "runtime",
      };
    case "claim-end":
      return {
        what: `Writing the end of this host's launch claim on ${row.target}`,
        record: "forge",
      };
    default:
      return {
        what: `Writing the follow-up's answer on its marker on ${row.target}`,
        record: "forge",
      };
  }
}

const RECEIPT =
  "Each tick's receipt lists it under failures (`jig receipts dispatch`).";

/** What the key of a host failure's notice starts with, in place of a repository's slug. */
export const HOST_NOTICE = "host";

/** What a skipped-names notice key starts with. */
export const WEIGHTS_SKIP_KEY = `${HOST_NOTICE} weights skip `;

/**
 * The notice keys of this host's own failures that stand: each row's, of
 * its repositories' turns and of its ticks, a quiet row's left out, and
 * each cause's those rows share, whichever `failures.group` tells them.
 */
export function hostNoticeKeys(rows: readonly FailureRow[]): Set<string> {
  const standing = standingHostRows(rows);
  return new Set([
    ...standing.map((r) => hostCause(HOST_NOTICE, r).notice?.key as string),
    ...[...byCause(standing).keys()].map(groupKey),
  ]);
}

/** The notice key of a cause's group: its cause alone. */
function groupKey(cause: RowCause): string {
  return failingNotice(HOST_NOTICE, groupIdentity(cause), []).key;
}

/** What a cause's group is keyed by. */
function groupIdentity(cause: RowCause): string {
  return `${cause} failing`;
}

/** A host row's scope, as a cause's notice lists it. */
function scopeOf(row: FailureRow): string {
  return row.kind === "repository"
    ? `the dispatcher's turn for ${row.target}`
    : `this host's dispatcher ${row.target}`;
}

/**
 * The notification of a cause's host rows, one of them past the threshold:
 * every scope it fails, each with its own count and since when.
 */
function groupCause(cause: RowCause, members: readonly FailureRow[]): Action {
  const since = earliest(members);
  const latest = members.reduce((a, b) => (b.lastAt > a.lastAt ? b : a));
  const words = CAUSE_WORDS[cause];
  const scopes = members.map(
    (r) =>
      `${scopeOf(r)}: failed ${times(r.count)} in a row since ${r.firstAt}; the last failure: ${sentence(r.reason)}`,
  );
  return {
    stage: "notify",
    target: `this host's failures from ${words}`,
    record: "runtime",
    reason: `${members.length === 1 ? "one scope fails" : `${members.length} scopes fail`} with one cause, ${words}, since ${since}: ${latest.reason}`,
    evidence: {
      failures: members.reduce((n, r) => Math.max(n, r.count), 0),
      since,
      last: latest.reason,
      fault: cause,
      scopes: members.map((r) => r.target).join(", "),
    },
    cause: "host-failing",
    notice: failingNotice(HOST_NOTICE, groupIdentity(cause), [
      `This host's own turns have been failing since ${since}, all with one cause: ${words}. Each scope it fails:`,
      ...scopes.map((s) => `- ${s}`),
      `Each scope counts and clears on its own; this notice retires once none of them fails for this cause. ${RECEIPT}`,
    ]),
  };
}

/** The cause for one row past the threshold. */
function causeOf(
  slug: string,
  row: FailureRow,
  cause: FailureCause,
  record: RecordName,
  lines: string[],
): Action {
  // Every repository's row has the key `repository`: its path tells them apart.
  const what = row.kind === "repository" ? `repository ${row.repo}` : row.key;
  // A failure that ended a quiet is a new notice: the destination may still hold the one before it.
  const again = row.renewals > 0 ? ` (again ${row.renewals})` : "";
  const key = `${what} failing since ${row.firstAt}${again}`;
  return {
    stage: "notify",
    target: row.target,
    record,
    reason: `failed ${times(row.count)} in a row since ${row.firstAt}: ${row.reason}`,
    evidence: {
      failures: row.count,
      since: row.firstAt,
      last: row.reason,
      ...(isActionKind(row.kind)
        ? { row: row.key, next: isoFromMs(row.nextAtMs) }
        : {}),
    },
    cause,
    notice: failingNotice(slug, key, lines),
  };
}

/** The notification of an action's row past the threshold. */
function actionCause(slug: string, row: FailureRow): Action {
  const { what, record } = actionOf(row);
  return causeOf(slug, row, "action-failing", record, [
    `${what} has failed ${times(row.count)} in a row since ${row.firstAt}. The last failure: ${sentence(row.reason)}`,
    `The tick backs off between tries, the next at ${isoFromMs(row.nextAtMs)}, and keeps trying while the action is wanted; this notice retires once it succeeds or is no longer wanted. ${RECEIPT}`,
  ]);
}

/** The notification of a repository's or the tick's row past the threshold. */
function hostCause(slug: string, row: FailureRow): Action {
  if (row.kind === "repository")
    return causeOf(slug, row, "repository-failing", "runtime", [
      `The dispatcher's turn for ${row.target} has failed ${row.count === 1 ? "one tick" : `${row.count} ticks`} in a row since ${row.firstAt}. The last failure: ${sentence(row.reason)}`,
      `While it fails, whatever the failure keeps the tick from reading is neither launched nor labelled for it; this notice retires at the first tick that reads it whole. ${RECEIPT}`,
    ]);
  return causeOf(slug, row, "ticks-failing", "runtime", [
    `This host's dispatcher ${row.target} have exited 1 ${times(row.count)} in a row since ${row.firstAt}. The last failure: ${sentence(row.reason)}`,
    `Read the latest receipt and the tick's journal for what failed; this notice retires at the first such tick that exits 0, or at the first tick that reads that repository whole and exits 0. ${RECEIPT}`,
  ]);
}

/** The path of the repository this host notifies its own failures at; `null` when it owns none with `notify`. */
export function homeOf(
  machine: Pick<MachineConfig, "repositories">,
  rows: readonly FailureRow[],
): string | null {
  const candidates = machine.repositories.filter(
    (r) => r.owner && r.stages.includes("notify"),
  );
  const failing = new Set(
    rows.filter((r) => r.kind === "repository").map((r) => r.repo),
  );
  return (
    candidates.find((r) => !failing.has(r.path))?.path ??
    candidates[0]?.path ??
    null
  );
}

/**
 * The notifications the failure ledger asks of one repository's turn: its
 * actions' rows past the threshold, and at the host's home, the rows of the
 * repositories this host owns and of its ticks. A failure's own
 * notification is never notified again.
 */
export function failureCauses(
  slug: string,
  path: string,
  rows: readonly FailureRow[],
  machine: Pick<MachineConfig, "repositories" | "failures">,
): Action[] {
  const settings: FailureSettings = failureSettings(machine);
  const due = (r: FailureRow) => escalates(r, settings);
  const actions = rows
    .filter(
      (r) =>
        r.repo === slug &&
        isActionKind(r.kind) &&
        r.kind !== "failure-notice" &&
        due(r),
    )
    .map((r) => actionCause(slug, r));
  if (homeOf(machine, rows) !== resolve(path)) return actions;
  const owned = new Set(
    machine.repositories.filter((r) => r.owner).map((r) => r.path),
  );
  const mine = standingHostRows(rows).filter(
    (r) => r.kind === "tick" || owned.has(r.repo),
  );
  if (settings.group === "scope") {
    for (const r of mine) if (due(r)) actions.push(hostCause(HOST_NOTICE, r));
    return actions;
  }
  for (const [cause, members] of byCause(mine))
    if (members.some(due)) actions.push(groupCause(cause, members));
  return actions;
}

/**
 * The notice that the host's weights file names accounts the machine file
 * does not list, keyed by those names, so one set is told once and a
 * changed set is a new notice. The names are skipped: an account meant to
 * be paused under a misspelt name keeps running, and this is how a person
 * learns of it.
 */
export function skippedWeightsCause(
  weights: AccountWeights | undefined,
  machine: Pick<MachineConfig, "accounts">,
): Action | null {
  const found = skippedAccountNames(weights);
  if (found === null) return null;
  const { names: skipped, path: file } = found;
  // Quoted, so a name holding a comma or a line break keeps the key one line and one set one key.
  const names = skipped.map((name) => JSON.stringify(name)).join(", ");
  const listed = machine.accounts.map((a) => a.name).join(", ");
  return {
    stage: "notify",
    target: "this host's account weights",
    record: "runtime",
    reason: `${file} names ${skipped.length === 1 ? "an account" : "accounts"} the machine file does not list, skipped: ${names}`,
    evidence: { skipped: names, file, listed },
    cause: "host-failing",
    notice: failingNotice(HOST_NOTICE, `weights skip ${names}`, [
      `The host's weights file ${file} names ${skipped.length === 1 ? "an account" : "accounts"} the machine file does not list: ${names}. The dispatcher skips ${skipped.length === 1 ? "it" : "them"} and applies the file's other weights.`,
      `The machine file lists: ${listed}. An account the weights file does not name has weight 100, so an account meant to be paused under a misspelt name keeps taking launches.`,
      `Fix or remove ${skipped.length === 1 ? "the name" : "the names"} in the weights file; this notice retires at the first tick that reads none. ${RECEIPT}`,
    ]),
  };
}

/**
 * The keys of the host notices the weights file makes stand this tick, at every repository: a home that moves keeps the record of one already told.
 * `null` when the file was not read whole (an unreadable document or an invalid weight): what stands is unknown, so no record of one is retired.
 */
export function standingWeightsKeys(
  weights: AccountWeights | undefined,
  machine: Pick<MachineConfig, "accounts"> | null | undefined,
): string[] | null {
  for (const weight of weights?.values() ?? [])
    if (weight.configured === null) return null;
  const key =
    machine == null
      ? undefined
      : skippedWeightsCause(weights, machine)?.notice?.key;
  return key === undefined ? [] : [key];
}

/** Combine standing host notice keys (weights skips + shared-account quota incidents). */
export function standingHostNoticeKeys(
  weights: AccountWeights | undefined,
  machine: Pick<MachineConfig, "accounts" | "wallBackoffMs"> | null | undefined,
  nowMs: number,
  root: string,
): string[] | null {
  const weightKeys = standingWeightsKeys(weights, machine);
  const quotaKeys =
    machine == null
      ? []
      : standingSharedAccountQuotaKeys(
          machine.accounts,
          nowMs,
          machine.wallBackoffMs,
          root,
        );
  if (weightKeys === null) return null;
  return [...weightKeys, ...quotaKeys];
}

/** The failure ledger's notifications for one opened repository, with `--apply` where this host notifies for it. */
export function planFailureNotices(
  context: TickContext,
  opened: OpenedRepo,
): Action[] {
  const machine = context.options.machine;
  if (
    context.apply === null ||
    machine == null ||
    !opened.owner ||
    !opened.stages.has("notify")
  )
    return [];
  const root = context.apply.root ?? stateRoot();
  const rows = readFailures(undefined, root);
  const actions = failureCauses(
    opened.repo.slug,
    opened.repo.path,
    rows,
    machine,
  );
  const atHome = homeOf(machine, rows) === resolve(opened.repo.path);
  const skipped = atHome ? skippedWeightsCause(context.weights, machine) : null;
  const sharedQuota = atHome
    ? sharedAccountQuotaActions(
        machine.accounts,
        context.nowMs,
        machine.wallBackoffMs,
        root,
      )
    : [];
  return [...actions, ...(skipped === null ? [] : [skipped]), ...sharedQuota];
}
