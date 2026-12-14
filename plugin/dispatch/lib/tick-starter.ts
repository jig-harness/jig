/**
 * What started a tick, for its receipt (`startedBy`), and for each launch
 * the tick starts (the launch record's `startedBy`, which its outcome row
 * keeps). One value, or several joined by commas when several requesters
 * asked for one woken tick:
 *
 * - `sweep`: the installed timer's launcher, which runs the scheduled
 *   upgrade first. A receipt an earlier release wrote says `timer`, which
 *   reads as `sweep`;
 * - `command`: the `jig` command a person or a script ran;
 * - `local`: the local loop;
 * - `probe:<service>`: the tick a change probe woke, by the service it
 *   asked (`probe:forge`, `probe:linear`; later `probe:jira`, `probe:hub`);
 * - `wake:<requester>`: the tick a wake woke, by who asked (`wake:send`,
 *   `jig send`'s); `wake` alone when the request named nobody (one an
 *   earlier release wrote);
 * - any other name another launcher gives itself in `JIG_STARTED_BY`.
 *
 * The launcher passes `JIG_STARTED_BY` from its own role
 * (`runtime/launcher.ts`), and the wake waiter sets it itself to the
 * requesters of the requests the run takes (`wake-tick.ts`), so a command
 * that sets its own role on the way keeps it. A launcher copy an earlier
 * release wrote passes none: the scheduled upgrade's result it passes
 * (`JIG_SCHEDULED_UPGRADE`) still names the sweep. Nothing said leaves the
 * field out.
 */
import type { TickReceipt } from "../receipts.ts";
import {
  SCHEDULED_UPGRADE_ENV,
  takeScheduledUpgrade,
} from "../../runtime/upgrade-record.ts";

/** The variable a launcher names what started the tick in. */
const STARTED_BY_ENV = "JIG_STARTED_BY";

/** The longest value the receipt keeps. */
const NAME_LIMIT = 300;

/** The timer's tick. */
const SWEEP_CAUSE = "sweep";
/** What an earlier release called the timer's tick. */
const LEGACY_SWEEP = "timer";
/** A wake whose request named no requester. */
export const WAKE_CAUSE = "wake";
/** The local loop's wake. */
const LOCAL_CAUSE = "local";

/** The causes a `startedBy` value names, in its order, each once, `timer` read as `sweep`; none for an absent value. */
export function tickCauses(startedBy: string | undefined): string[] {
  if (startedBy === undefined) return [];
  const causes = startedBy
    .split(",")
    .map((cause) => cause.trim())
    .filter((cause) => cause !== "")
    .map((cause) => (cause === LEGACY_SWEEP ? SWEEP_CAUSE : cause));
  return [...new Set(causes)];
}

/** Several causes as one `startedBy` value. */
export function joinCauses(causes: readonly string[]): string {
  return [...new Set(causes)].join(",");
}

/** Whether `startedBy` names the sweep alone. */
export function isSweep(startedBy: string | undefined): boolean {
  const causes = tickCauses(startedBy);
  return causes.length === 1 && causes[0] === SWEEP_CAUSE;
}

/** Whether one cause is a wake, a probe or the local loop: what brings a change to a tick before the sweep. */
function brings(cause: string): boolean {
  return (
    cause === WAKE_CAUSE ||
    cause === LOCAL_CAUSE ||
    cause.startsWith(`${WAKE_CAUSE}:`) ||
    cause.startsWith("probe:")
  );
}

/** Whether a tick `startedBy` names was started by a wake, a probe or the local loop. */
export function broughtBy(startedBy: string | undefined): boolean {
  return tickCauses(startedBy).some(brings);
}

/** The leading causes whose joined value fits `NAME_LIMIT`: a later cause is kept whole or left out, and a first one longer than the limit is shortened to it. */
function wholeCauses(causes: readonly string[]): string[] {
  const [first] = causes;
  if (first !== undefined && first.length > NAME_LIMIT)
    return [first.slice(0, NAME_LIMIT)];
  const kept: string[] = [];
  for (const cause of causes) {
    if (joinCauses([...kept, cause]).length > NAME_LIMIT) break;
    kept.push(cause);
  }
  return kept;
}

/** What started this tick, kept for the launches it records (`currentTickStarter`). */
let current: string | undefined;
/** Pull requests named by a `jig send` wake that started this tick (`currentWakePulls`). */
let currentPulls: WakePull[] = [];

/**
 * What started this tick, taken out of the environment so the sessions it
 * launches never carry it; read before the scheduled upgrade is taken. The
 * value is kept for the launch records this tick writes.
 */
export function takeTickStarter(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const named = env[STARTED_BY_ENV]?.trim();
  delete env[STARTED_BY_ENV];
  currentPulls = takeWakePulls(env);
  if (named) {
    const causes = wholeCauses(tickCauses(named));
    current = causes.length === 0 ? undefined : joinCauses(causes);
  } else
    current =
      env[SCHEDULED_UPGRADE_ENV] === undefined ? undefined : SWEEP_CAUSE;
  return current;
}

/** What started the tick this process runs, as its last `takeTickStarter` read it; `undefined` before one, or when nothing said. */
export function currentTickStarter(): string | undefined {
  return current;
}

/** Pull requests named by the wake that started this tick, as its last `takeTickStarter` read them. */
export function currentWakePulls(): readonly WakePull[] {
  return currentPulls;
}

/** Take the launcher's receipt metadata out of the environment before launching passes. */
export function tickReceiptOrigin(): Pick<
  TickReceipt,
  "startedBy" | "upgrade"
> {
  const startedBy = takeTickStarter();
  return {
    ...(startedBy === undefined ? {} : { startedBy }),
    ...upgradeField(),
  };
}

export function upgradeField(): Pick<TickReceipt, "upgrade"> {
  const upgrade = takeScheduledUpgrade();
  return upgrade === undefined ? {} : { upgrade };
}

/** The variable the wake waiter names pull requests from `jig send` requests in. */
export const WAKE_PULLS_ENV = "JIG_WAKE_PULLS";

/** A pull request named by a `jig send` wake request for one repository. */
export interface WakePull {
  readonly repository: string;
  readonly pull: number;
}

const SEND_DRIVE_REASON =
  /^send:\s+\S+\s+drive@([\w.-]+\/[\w.-]+)#([1-9]\d*)(?:\s|$)/u;
const WAKE_PULL_TOKEN = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/u;

/**
 * `pulls`, one per repository and number. Every named pull request is kept:
 * the reads that use them page by the hub's own target limit, and a wake
 * batch that drops one here loses that send, because the waiter removes every
 * request its run took.
 */
function dedupeWakePulls(pulls: readonly WakePull[]): WakePull[] {
  const seen = new Set<string>();
  const out: WakePull[] = [];
  for (const one of pulls) {
    const repository = one.repository.toLowerCase();
    const key = `${repository}#${one.pull}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ repository, pull: one.pull });
  }
  return out;
}

function matchWakePulls(items: readonly string[], pattern: RegExp): WakePull[] {
  const found: WakePull[] = [];
  for (const item of items) {
    const match = pattern.exec(item.trim());
    if (match === null) continue;
    const pull = Number(match[2]);
    if (!Number.isSafeInteger(pull) || pull < 1) continue;
    found.push({ repository: match[1] as string, pull });
  }
  return dedupeWakePulls(found);
}

/** Pull requests named by `jig send` drive wake reasons (`send: <verb> drive@<owner/name>#<n>`). */
export function wakePullsFromReasons(reasons: readonly string[]): WakePull[] {
  return matchWakePulls(reasons, SEND_DRIVE_REASON);
}

/** Encode wake pull requests for `WAKE_PULLS_ENV`. */
export function formatWakePulls(pulls: readonly WakePull[]): string {
  return dedupeWakePulls(pulls)
    .map(({ repository, pull }) => `${repository}#${pull}`)
    .join(",");
}

/** Parse comma-separated `<owner/name>#<n>` wake pull requests. */
export function parseWakePulls(raw: string | undefined): WakePull[] {
  return raw === undefined
    ? []
    : matchWakePulls(raw.split(","), WAKE_PULL_TOKEN);
}

/** Take `WAKE_PULLS_ENV` out of the environment so launched sessions never inherit it. */
export function takeWakePulls(
  env: NodeJS.ProcessEnv = process.env,
): WakePull[] {
  const raw = env[WAKE_PULLS_ENV];
  delete env[WAKE_PULLS_ENV];
  return parseWakePulls(raw);
}
