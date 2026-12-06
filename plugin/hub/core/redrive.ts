/**
 * The redrive job: every 10 minutes, asks GitHub to send again each
 * delivery to the hub's App that failed or timed out and that the hub has
 * not admitted, within the 3 days GitHub keeps its delivery log
 * ([design/control-plane.md § The world view: events first, reconciled](../../../design/control-plane.md#the-world-view-events-first-reconciled)).
 * GitHub does not resend a failed delivery on its own; Linear does, so
 * only GitHub's are redriven.
 *
 * A run reads the App's delivery log a page at a time, newest first
 * (`GET /app/hook/deliveries`, the `Link` header's cursor to the next
 * page), back to its window's start: the redrive mark (`redrive_marks`)
 * less `MARK_MARGIN_MS`, and never more than 3 days back, the bound
 * applied again at every step. The mark is where the last finished run
 * reached: the newest delivery it saw, or the oldest attempt of a delivery
 * it asked for, so a delivery still being redriven keeps every attempt of
 * it in the next run's window.
 *
 * Every attempt of one delivery shares its GUID. Reading the window
 * gathers, per GUID in it, whether its newest attempt failed and how many
 * of its attempts were redeliveries; once read, each GUID whose newest
 * attempt failed, that has fewer than `MOST_REDELIVERIES` redeliveries, and
 * that the directory's index of admitted ids does not hold (an attempt the
 * hub admitted and GitHub saw fail is held) is asked for
 * once (`POST /app/hook/deliveries/{id}/attempts`), one a step. A failed
 * GUID the index does not hold that has reached the cap is recorded as
 * given up (`hub.webhook.redrive-given-up`), once a run.
 *
 * A request GitHub refuses for that delivery alone (`not-found`,
 * `invalid`) is recorded as an event and the job goes on. Any other
 * failure of a request fails the step and keeps the delivery pending: one
 * that clears by waiting (`rate-limited`, `unreachable`, `server-fault`,
 * `too-costly`), and `unauthorized`, which says the App's credential is
 * refused for every delivery alike. A page of the log that fails by
 * waiting fails the step too; one that fails any other way or contains
 * malformed data is recorded (`hub.webhook.redrive-page-unreadable`) and ends the
 * run once it has asked for what it read, the mark left where it was, so
 * the next run reads from the first page again. What a run has read and
 * which deliveries it still has to ask for are its stored progress, so a
 * stopped run resumes without asking again for what it asked. Every call
 * goes through the outbound port, the App's governed transport; these
 * redelivery requests to the App's own webhook are the only writes the hub
 * sends to the forge.
 */
import {
  installationId,
  readInstallationOwner,
  servesGithubOwner,
} from "./github-owners.ts";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { FailureClass } from "../../shared/outbound/failure.ts";
import { parseMs } from "../../shared/time.ts";
import { runJob } from "./jobs.ts";
import { DIRECTORY_PARTITION } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import type { JobHandler, SchedulingFailureCode } from "./scheduling.ts";
import type { UnitContext } from "./unit.ts";
import {
  readAdmittedDeliveries,
  readRedriveMark,
  saveRedriveMark,
} from "./webhook-operations.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The redrive job's name. */
export const REDRIVE_JOB = "webhooks:redrive";
/** How often it runs. */
const REDRIVE_EVERY_MS = 10 * 60 * 1000;
/** How long GitHub keeps a delivery to send again. */
export const GITHUB_KEEPS_DELIVERIES_MS = 3 * DAY_MS;
/** How far before the redrive mark a run starts reading, for deliveries logged late. */
export const MARK_MARGIN_MS = 15 * 60 * 1000;
/** The most redeliveries one delivery is asked for. */
const MOST_REDELIVERIES = 3;
/** How long one run may take, and its lease: shorter than the cadence, so runs never queue. */
const REDRIVE_TIMEOUT_MS = 5 * 60 * 1000;
/** The first page of the App's delivery log. */
export const FIRST_PAGE = "/app/hook/deliveries?per_page=100";
/** Each log page costs one REST request and no GraphQL points. */
export const LIST_DELIVERIES_OPERATION = "GET /app/hook/deliveries";
/** What the cost ledger counts a redelivery under. */
const REDELIVER_OPERATION = "POST /app/hook/deliveries/{}/attempts";
/** The most delivery ids one read of the admitted index takes. */
const ADMITTED_READ = 1_000;
/** The failures that clear by waiting: they fail the step, and a later run asks again. */
const RETRYABLE: ReadonlySet<FailureClass> = new Set([
  "rate-limited",
  "unreachable",
  "server-fault",
  "too-costly",
]);
/** The refusals of a redelivery request that concern that delivery alone: recorded, and the run goes on. */
const REFUSES_DELIVERY: ReadonlySet<FailureClass> = new Set([
  "not-found",
  "invalid",
]);

/** Schedules the redrive job every 10 minutes. */
export function scheduleRedrive(
  ports: Pick<HubPorts, "scheduling">,
  context: UnitContext,
): Promise<Outcome<void, SchedulingFailureCode>> {
  return ports.scheduling.schedule(context, REDRIVE_JOB, {
    everyMs: REDRIVE_EVERY_MS,
  });
}

/** An exact decimal string. Saved progress from an older run may hold a safe integer. */
type StoredAttemptId = string | number;

/** What the window holds of one GUID: its newest attempt's id, whether that failed, its redeliveries and its oldest attempt's time. */
type SeenDelivery = readonly [
  id: StoredAttemptId,
  failed: boolean,
  redeliveries: number,
  oldestAt: number,
];
type Seen =
  | SeenDelivery
  | readonly [...SeenDelivery, installation: number | null];

/** The newest attempt's id, the delivery's GUID, its oldest attempt's time and installation. */
type DeliveryAttempt = readonly [
  id: StoredAttemptId,
  guid: string,
  oldestAt: number,
];
type Ask =
  | DeliveryAttempt
  | readonly [...DeliveryAttempt, installation: number | null];

/**
 * Where a run is: the page it reads next (null once the window is read),
 * how far back it reads, the newest delivery time it saw, the GUIDs it saw
 * (while reading), the deliveries it still has to ask for (once read), the
 * oldest attempt of a delivery it asked for, and whether a page went
 * unread, which leaves the mark where it was.
 */
type RedriveProgress = {
  readonly next: string | null;
  readonly since: number;
  readonly reached: number | null;
  readonly seen: Readonly<Record<string, Seen>>;
  readonly pending: readonly Ask[];
  readonly holdFrom: number | null;
  readonly unread?: boolean;
  readonly withInstallations?: true;
};

/** One entry of the delivery log, as far as the job reads it. */
interface Attempt {
  readonly id: string;
  readonly guid: string;
  readonly ok: boolean;
  readonly redelivery: boolean;
  readonly at: number;
  readonly installation: number | null;
}

function attemptOf(entry: unknown): Outcome<Attempt, "invalid"> {
  if (!isRecord(entry)) return failed("invalid", "entry must be an object");
  const { id, guid, delivered_at, status, redelivery } = entry;
  if (
    typeof id === "number"
      ? !Number.isSafeInteger(id) || id <= 0
      : typeof id !== "string" || !/^[1-9]\d*$/.test(id)
  )
    return failed("invalid", "id must be an exact positive integer");
  if (typeof guid !== "string" || guid.trim() === "")
    return failed("invalid", "guid must be a non-empty string");
  const at =
    typeof delivered_at === "string" ? parseMs(delivered_at) : Number.NaN;
  if (!Number.isFinite(at))
    return failed("invalid", "delivered_at must be a timestamp");
  if (typeof status !== "string" || status.trim() === "")
    return failed("invalid", "status must be a non-empty string");
  if (typeof redelivery !== "boolean")
    return failed("invalid", "redelivery must be a boolean");
  return ok({
    id: String(id),
    guid,
    ok: status === "OK",
    redelivery,
    at,
    installation: installationId(entry.installation_id) ?? null,
  });
}

export interface RedriveOptions {
  /** Whether the hub has a GitHub App to read the log as; without one, a run reports that and does nothing. */
  readonly configured: boolean;
  readonly githubOwners?: readonly string[];
  /** This run's holder id, for a test; a fresh random one when absent. */
  readonly holder?: string;
}

type RedrivePorts = Pick<
  HubPorts,
  "clock" | "observability" | "storage" | "outbound"
>;

type Step = Outcome<{ progress: RedriveProgress; done: boolean }, string>;

/** The redrive job's handler. */
export function redriveHandler(
  ports: RedrivePorts,
  options: RedriveOptions,
): JobHandler {
  return async (context, run) => {
    if (!options.configured) {
      ports.observability.event(context, {
        name: "hub.webhook.redrive-not-configured",
        at: ports.clock.now(),
        fields: { job: run.job },
      });
      return ok(undefined);
    }
    const remainingMs = context.deadlineAt - ports.clock.now();
    const ran = await runJob<RedriveProgress, string>(
      ports,
      {
        job: run.job,
        partition: DIRECTORY_PARTITION,
        timeoutMs: Math.max(1, Math.min(REDRIVE_TIMEOUT_MS, remainingMs)),
        leaseMs: REDRIVE_TIMEOUT_MS,
        stop: context.signal,
        ...(options.holder === undefined ? {} : { holder: options.holder }),
      },
      async (unit, stored) => {
        const progress =
          stored === null ||
          (options.githubOwners !== undefined &&
            stored.withInstallations !== true)
            ? await fresh(ports, unit)
            : ok(stored);
        if (!progress.ok) return progress;
        return redriveStep(ports, unit, progress.value, options.githubOwners);
      },
    );
    return ran.ok ? ok(undefined) : ran;
  };
}

/** A fresh run's progress: the window from the redrive mark, less the margin, bounded by 3 days. */
async function fresh(
  ports: RedrivePorts,
  context: UnitContext,
): Promise<Outcome<RedriveProgress, string>> {
  const mark = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    readRedriveMark,
    { source: "github" },
  );
  if (!mark.ok) return mark;
  const { reachedAt, holdFrom } = mark.value;
  return ok({
    next: FIRST_PAGE,
    withInstallations: true,
    since:
      reachedAt === null
        ? 0
        : Math.min(reachedAt, holdFrom ?? reachedAt) - MARK_MARGIN_MS,
    reached: null,
    seen: {},
    pending: [],
    holdFrom: null,
  });
}

/** One step: ask for the next pending delivery, read the next page, or save the mark and finish. */
function redriveStep(
  ports: RedrivePorts,
  context: UnitContext,
  progress: RedriveProgress,
  owners: readonly string[] | undefined,
): Promise<Step> {
  const at = {
    ...progress,
    since: Math.max(
      progress.since,
      ports.clock.now() - GITHUB_KEEPS_DELIVERIES_MS,
    ),
  };
  if (at.pending.length > 0) return askNext(ports, context, at, owners);
  if (at.next !== null) return readPage(ports, context, at, at.next);
  return finishRun(ports, context, at);
}

/** Saves the mark the next run reads from, unless a page went unread, and ends the run. */
async function finishRun(
  ports: RedrivePorts,
  context: UnitContext,
  at: RedriveProgress,
): Promise<Step> {
  if (at.unread === true) return ok({ progress: at, done: true });
  if (at.reached !== null) {
    const saved = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      saveRedriveMark,
      { source: "github", reachedAt: at.reached, holdFrom: at.holdFrom },
    );
    if (!saved.ok) return saved;
  }
  return ok({ progress: at, done: true });
}

async function canRedeliver(
  ports: RedrivePorts,
  context: UnitContext,
  owners: readonly string[] | undefined,
  installation: number | null | undefined,
): Promise<Outcome<boolean, string>> {
  if (owners === undefined) return ok(true);
  if (installation == null || owners.length === 0) return ok(false);
  const owner = await readInstallationOwner(
    ports.outbound,
    context,
    installation,
  );
  return owner.ok ? ok(servesGithubOwner(owners, owner.value)) : owner;
}

function redeliveryRefused(
  ports: RedrivePorts,
  context: UnitContext,
  guid: string,
  failure: { readonly code: string; readonly reason: string },
): void {
  ports.observability.event(context, {
    name: "hub.webhook.redelivery-refused",
    at: ports.clock.now(),
    code: failure.code,
    fields: { delivery: guid, reason: failure.reason },
  });
}

/** Asks GitHub to send the first pending delivery again; a refusal of that delivery alone is recorded and passed, any other failure fails the step. */
async function askNext(
  ports: RedrivePorts,
  context: UnitContext,
  at: RedriveProgress,
  owners: readonly string[] | undefined,
): Promise<Step> {
  const [ask, ...rest] = at.pending as [Ask, ...Ask[]];
  const [id, guid, oldestAt, installation] = ask;
  const served = await canRedeliver(ports, context, owners, installation);
  if (!served.ok) {
    if (served.failure.code !== "not-found") return served;
    redeliveryRefused(ports, context, guid, served.failure);
  }
  if (!served.ok || !served.value)
    return ok({ progress: { ...at, pending: rest }, done: false });
  const sent = await ports.outbound.call(context, {
    system: "github",
    operation: REDELIVER_OPERATION,
    repository: null,
    read: false,
    method: "POST",
    path: `/app/hook/deliveries/${id}/attempts`,
  });
  if (!sent.ok && !REFUSES_DELIVERY.has(sent.failure.code)) return sent;
  const now = ports.clock.now();
  if (sent.ok)
    ports.observability.event(context, {
      name: "hub.webhook.redelivered",
      at: now,
      fields: { delivery: guid },
    });
  else redeliveryRefused(ports, context, guid, sent.failure);
  const holdFrom = sent.ok
    ? Math.min(at.holdFrom ?? oldestAt, oldestAt)
    : at.holdFrom;
  return ok({ progress: { ...at, pending: rest, holdFrom }, done: false });
}

/** Reads one page of the log into `seen`; once the window is read, sets what to ask for. */
async function readPage(
  ports: RedrivePorts,
  context: UnitContext,
  at: RedriveProgress,
  path: string,
): Promise<Step> {
  const page = await ports.outbound.call(context, {
    system: "github",
    operation: LIST_DELIVERIES_OPERATION,
    repository: null,
    read: true,
    method: "GET",
    path,
  });
  if (!page.ok)
    return RETRYABLE.has(page.failure.code) ||
      page.failure.code === "unauthorized"
      ? page
      : pageUnread(ports, context, at, page.failure);
  const body = page.value.body;
  if (!Array.isArray(body))
    return pageUnread(ports, context, at, {
      code: "invalid",
      reason: `the delivery log's page ${path} is not a list of deliveries`,
    });
  const read: Attempt[] = [];
  const unread: string[] = [];
  for (const entry of body) {
    const attempt = attemptOf(entry);
    if (attempt.ok) read.push(attempt.value);
    else unread.push(attempt.failure.reason);
  }
  if (unread.length > 0)
    return pageUnread(ports, context, at, {
      code: "invalid",
      reason: `the delivery log's page ${path} has ${unread.length} unreadable delivery entries (${[...new Set(unread)].join(", ")})`,
    });
  const recent = read.filter((attempt) => attempt.at >= at.since);
  const seen = gather(at.seen, recent);
  const reached = recent.reduce<number | null>(
    (newest, attempt) => Math.max(newest ?? attempt.at, attempt.at),
    at.reached,
  );
  const next = page.value.next ?? null;
  if (next !== null && recent.length === read.length)
    return ok({ progress: { ...at, next, seen, reached }, done: false });
  const pending = await toAsk(ports, context, seen);
  if (!pending.ok) return pending;
  return ok({
    progress: { ...at, next: null, seen: {}, reached, pending: pending.value },
    done: false,
  });
}

/**
 * A page that cannot be read by waiting: recorded, and the run asks for
 * what it read so far and ends with the mark where it was.
 */
async function pageUnread(
  ports: RedrivePorts,
  context: UnitContext,
  at: RedriveProgress,
  failure: { readonly code: string; readonly reason: string },
): Promise<Step> {
  ports.observability.event(context, {
    name: "hub.webhook.redrive-page-unreadable",
    at: ports.clock.now(),
    code: failure.code,
    fields: { reason: failure.reason },
  });
  const pending = await toAsk(ports, context, at.seen);
  if (!pending.ok) return pending;
  return ok({
    progress: {
      ...at,
      next: null,
      seen: {},
      pending: pending.value,
      unread: true,
    },
    done: false,
  });
}

/** `seen` with `recent` added, newest first, so a GUID's first attempt seen is its newest. */
function gather(
  seen: Readonly<Record<string, Seen>>,
  recent: readonly Attempt[],
): Record<string, Seen> {
  const gathered: Record<string, Seen> = { ...seen };
  for (const attempt of recent) {
    const known = gathered[attempt.guid];
    const redelivered = attempt.redelivery ? 1 : 0;
    gathered[attempt.guid] =
      known === undefined
        ? [
            attempt.id,
            !attempt.ok,
            redelivered,
            attempt.at,
            attempt.installation,
          ]
        : [
            known[0],
            known[1],
            known[2] + redelivered,
            Math.min(known[3], attempt.at),
            known[4] ?? null,
          ];
  }
  return gathered;
}

/**
 * The GUIDs whose newest attempt failed, under the redelivery cap, that
 * the directory's index does not hold; one at the cap is recorded as
 * given up.
 */
async function toAsk(
  ports: RedrivePorts,
  context: UnitContext,
  seen: Readonly<Record<string, Seen>>,
): Promise<Outcome<Ask[], string>> {
  const candidates = Object.entries(seen).filter(
    ([, [, failedLast]]) => failedLast,
  );
  const held = new Set<string>();
  for (let from = 0; from < candidates.length; from += ADMITTED_READ) {
    const admitted = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      readAdmittedDeliveries,
      {
        source: "github",
        deliveryIds: candidates
          .slice(from, from + ADMITTED_READ)
          .map(([guid]) => guid),
      },
    );
    if (!admitted.ok) return admitted;
    for (const guid of admitted.value) held.add(guid);
  }
  const asks: Ask[] = [];
  for (const [
    guid,
    [id, , redeliveries, oldestAt, installation],
  ] of candidates) {
    if (held.has(guid)) continue;
    if (redeliveries < MOST_REDELIVERIES)
      asks.push([id, guid, oldestAt, installation ?? null]);
    else
      ports.observability.event(context, {
        name: "hub.webhook.redrive-given-up",
        at: ports.clock.now(),
        fields: { delivery: guid, redeliveries },
      });
  }
  return ok(asks);
}
