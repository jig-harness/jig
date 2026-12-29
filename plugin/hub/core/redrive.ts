/**
 * Every ten minutes, read the GitHub App's delivery log newest first and
 * ask for failed deliveries the hub has yet to admit. The reconciliation
 * sweep covers older deliveries. The window starts at the saved mark less
 * a margin for late log entries, or earlier when work is outstanding,
 * bounded by the sweep interval.
 *
 * A new run reads from the first page even when the previous run stopped,
 * and once it reads past what that run read, and past the original of each
 * delivery it left waiting there, it goes on from the older page that run
 * did not. The checkpoint (`redrive-checkpoint.ts`) keeps the
 * failures not yet asked for and, until the delivery ages out, what was
 * asked of each: a lagging delivery log causes no duplicate request, and
 * the original time holds when a scan reads only some of a delivery's
 * attempts. A retried delivery, or one an earlier run left, waits until
 * this run reads its original attempt, so redeliveries asked for by anyone
 * count toward the cap. A refusal of a
 * single delivery is recorded and passed. A transport failure that needs a later retry is surfaced. A slow
 * or unreadable older page allows work from the pages already read, with the
 * mark left in place for the next run.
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
import { runJob, type StepResult } from "./jobs.ts";
import type { OutboundOutcome } from "./outbound.ts";
import { DIRECTORY_PARTITION } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import {
  type Ask,
  type Asked,
  mergeSeen,
  notYetAsked,
  onward,
  own,
  type Resume,
  type Seen,
  unfinishedWork,
} from "./redrive-checkpoint.ts";
import type { JobHandler, SchedulingFailureCode } from "./scheduling.ts";
import { METRIC } from "./signals.ts";
import type { UnitContext } from "./unit.ts";
import {
  readAdmittedDeliveries,
  readRedriveMark,
  saveRedriveMark,
} from "./webhook-operations.ts";
import { SWEEP_MS } from "./world-sweep.ts";

/** The redrive job's name. */
export const REDRIVE_JOB = "webhooks:redrive";
/** How often it runs. */
const REDRIVE_EVERY_MS = 10 * 60 * 1000;
/** One request per ask, up to 480 requests an hour on the regular cadence. */
const REDELIVERIES_PER_RUN = 80;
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

type RedriveProgress = {
  readonly next: string | null;
  readonly since: number;
  readonly reached: number | null;
  /** The oldest attempt read on the way to `next`. */
  readonly oldest: number | null;
  readonly resume: Resume | null;
  readonly seen: Readonly<Record<string, Seen>>;
  /** Failures an earlier run read and did not ask for. */
  readonly carried: Readonly<Record<string, Seen>>;
  readonly pending: readonly Ask[];
  readonly asked: Readonly<Record<string, Asked>>;
  readonly requested: number;
  readonly expired: number;
  readonly unread?: boolean;
};

/** A GitHub v1 GUID retains the original delivery time across retries. */
function originalAt({ guid, at, redelivery }: Attempt): number | null {
  if (!redelivery) return at;
  const match =
    /^([0-9a-f]{8})-([0-9a-f]{4})-1([0-9a-f]{3})-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(
      guid,
    );
  if (match === null) return null;
  // UUID v1 counts 100 ns ticks since 1582-10-15.
  const ticks = BigInt(`0x${match[3]}${match[2]}${match[1]}`);
  return Math.min(at, Number((ticks - 122192928000000000n) / 10_000n));
}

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

type Step = Outcome<StepResult<RedriveProgress>, string>;

type Scan = {
  /** End the scan early enough to act on the failures it has found. */
  readonly deadlineAt: number;
  failure: OutboundOutcome<never> | null;
};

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
    const now = ports.clock.now();
    const timeoutMs = Math.max(
      1,
      Math.min(REDRIVE_TIMEOUT_MS, context.deadlineAt - now),
    );
    const scan: Scan = {
      deadlineAt: now + Math.ceil(timeoutMs / 2),
      failure: null,
    };
    let started = false;
    const ran = await runJob<RedriveProgress, string>(
      ports,
      {
        job: run.job,
        partition: DIRECTORY_PARTITION,
        timeoutMs,
        leaseMs: REDRIVE_TIMEOUT_MS,
        stop: context.signal,
        ...(options.holder === undefined ? {} : { holder: options.holder }),
      },
      async (unit, stored) => {
        if (started && stored !== null)
          return redriveStep(ports, unit, stored, scan, options.githubOwners);
        const progress = await fresh(ports, unit, stored);
        if (!progress.ok) return progress;
        started = true;
        return ok({ progress: progress.value, done: false });
      },
    );
    return ran.ok ? (scan.failure ?? ok(undefined)) : ran;
  };
}

/** Start at the head of the log, retaining the window needed for unfinished work. */
async function fresh(
  ports: RedrivePorts,
  context: UnitContext,
  stored: RedriveProgress | null,
): Promise<Outcome<RedriveProgress, string>> {
  const mark = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    readRedriveMark,
    { source: "github" },
  );
  if (!mark.ok) return mark;
  const { reachedAt } = mark.value;
  const cutoff = ports.clock.now() - SWEEP_MS;
  // Legacy progress records nothing asked and may hold a days-old queue.
  const previous = stored?.asked === undefined ? null : stored;
  const since = reachedAt === null ? cutoff : reachedAt - MARK_MARGIN_MS;
  const carried =
    previous === null
      ? {}
      : unfinishedWork(previous.carried, previous.seen, previous.pending);
  const asked = Object.fromEntries(
    Object.entries(previous?.asked ?? {}).filter(([, [, at]]) => at >= cutoff),
  );
  return ok({
    next: FIRST_PAGE,
    since: Math.min(since, previous?.since ?? cutoff),
    reached: null,
    oldest: null,
    resume: olderPages(previous, cutoff),
    seen: {},
    carried,
    pending: [],
    asked,
    requested: 0,
    expired: 0,
  });
}

/** The older pages an earlier run left unread, while they are still inside the window. */
function olderPages(
  previous: RedriveProgress | null,
  cutoff: number,
): Resume | null {
  if (previous === null) return null;
  const resume = previous.resume ?? stoppedAt(previous);
  return resume?.covered !== undefined && resume.tail >= cutoff ? resume : null;
}

/** Where a scan stopped, when it had read a page and had another to read. */
function stoppedAt({
  next,
  reached,
  oldest,
  seen,
}: RedriveProgress): Resume | null {
  return next === null ||
    next === FIRST_PAGE ||
    reached === null ||
    oldest === null
    ? null
    : { path: next, head: reached, tail: oldest, covered: seen };
}

/** Read the bounded window, then spend the run's request allowance. */
function redriveStep(
  ports: RedrivePorts,
  context: UnitContext,
  progress: RedriveProgress,
  scan: Scan,
  owners: readonly string[] | undefined,
): Promise<Step> {
  const cutoff = ports.clock.now() - SWEEP_MS;
  if (progress.next !== null) {
    if (ports.clock.now() >= scan.deadlineAt)
      return pageUnread(ports, context, resumable(progress), {
        code: "scan-deadline",
        reason: "the scan reached the time reserved for redelivery requests",
      });
    return readPage(ports, context, progress, progress.next, scan);
  }

  const pending = progress.pending.filter(([, , at]) => at >= cutoff);
  const at = {
    ...progress,
    pending,
    expired: progress.expired + progress.pending.length - pending.length,
  };
  if (pending.length > 0 && at.requested < REDELIVERIES_PER_RUN)
    return askNext(ports, context, at, owners);
  return finishRun(ports, context, at);
}

/** Saves the mark the next run reads from, unless a page went unread, and ends the run. */
async function finishRun(
  ports: RedrivePorts,
  context: UnitContext,
  at: RedriveProgress,
): Promise<Step> {
  if (at.unread !== true && at.reached !== null) {
    const saved = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      saveRedriveMark,
      { source: "github", reachedAt: at.reached, holdFrom: null },
    );
    if (!saved.ok) return saved;
  }
  if (at.expired > 0)
    ports.observability.event(context, {
      name: "hub.webhook.redrive-expired",
      at: ports.clock.now(),
      fields: { count: at.expired },
    });
  reportPending(ports, context, at);
  // Keep the attempt history of deliveries still eligible for another try.
  const since = [
    ...Object.values(at.asked).map(([, deliveryAt]) => deliveryAt),
    ...at.pending.map(([, , deliveryAt]) => deliveryAt),
    ...Object.values(at.carried).flatMap(
      ([, , , deliveryAt]) => deliveryAt ?? [],
    ),
  ].reduce(
    (oldest, deliveryAt) => Math.min(oldest, deliveryAt),
    at.unread === true ? at.since : (at.reached ?? ports.clock.now()),
  );
  return ok({
    progress: { ...at, since },
    done: true,
    retainProgress: true,
  });
}

async function canRedeliver(
  ports: RedrivePorts,
  context: UnitContext,
  owners: readonly string[] | undefined,
  installation: number | null,
): Promise<Outcome<boolean, string>> {
  if (owners === undefined) return ok(true);
  if (installation === null || owners.length === 0) return ok(false);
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
  const [id, guid, originalAt, attemptAt, redeliveryIds, installation] = ask;
  const redeliveries = redeliveriesOf(redeliveryIds, own(at.asked, guid));
  reportPending(ports, context, at);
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
  if (sent.ok) {
    ports.observability.event(context, {
      name: "hub.webhook.redelivered",
      at: ports.clock.now(),
      fields: { delivery: guid },
    });
    ports.observability.metric(context, {
      name: METRIC.webhookRedriven,
      value: 1,
      at: ports.clock.now(),
      labels: { source: "github" },
    });
  } else redeliveryRefused(ports, context, guid, sent.failure);
  return ok({
    progress: {
      ...at,
      pending: rest,
      asked: {
        ...at.asked,
        [guid]: [redeliveries + 1, originalAt, attemptAt, id] satisfies Asked,
      },
      requested: at.requested + 1,
    },
    done: false,
  });
}

function reportPending(
  ports: RedrivePorts,
  context: UnitContext,
  at: RedriveProgress,
) {
  ports.observability.metric(context, {
    name: METRIC.webhookRedrivePending,
    at: ports.clock.now(),
    value: at.pending.length + Object.keys(at.carried).length,
    labels: { source: "github" },
  });
}

/** Reads one page of the log into `seen`; once the window is read, sets what to ask for. */
async function readPage(
  ports: RedrivePorts,
  context: UnitContext,
  at: RedriveProgress,
  path: string,
  scan: Scan,
): Promise<Step> {
  const page = await ports.outbound.call(
    { ...context, deadlineAt: scan.deadlineAt },
    {
      system: "github",
      operation: LIST_DELIVERIES_OPERATION,
      repository: null,
      read: true,
      method: "GET",
      path,
    },
  );
  if (!page.ok) return handlePageFailure(ports, context, at, scan, page);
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
  const since = Math.max(at.since, ports.clock.now() - SWEEP_MS);
  const recent = read.filter((attempt) => attempt.at >= since);
  const seen = gather(at.seen, read);
  const reached = recent.reduce<number | null>(
    (newest, attempt) => Math.max(newest ?? attempt.at, attempt.at),
    at.reached,
  );
  const next = page.value.next ?? null;
  if (next === null || recent.length < read.length)
    return prepareAsks(ports, context, {
      ...at,
      reached,
      seen,
      resume: null,
    });
  const oldest = read.reduce<number | null>(
    (least, attempt) => Math.min(least ?? attempt.at, attempt.at),
    at.oldest,
  );
  const onwardPage = onward(at.resume, next, oldest);
  const joined = at.resume !== null && onwardPage.resume === null;
  return ok({
    progress: {
      ...at,
      reached,
      seen: joined ? mergeSeen(at.resume.covered, seen) : seen,
      ...onwardPage,
    },
    done: false,
  });
}

/** `at` stopped for a cause that waiting clears, so a later run reads on from here. */
function resumable(at: RedriveProgress): RedriveProgress {
  return { ...at, resume: at.resume ?? stoppedAt(at) };
}

function handlePageFailure(
  ports: RedrivePorts,
  context: UnitContext,
  at: RedriveProgress,
  scan: Scan,
  page: Extract<OutboundOutcome<never>, { ok: false }>,
): Promise<Step> {
  const { code } = page.failure;
  // The transport decides whether the requests may still be sent.
  if (RETRYABLE.has(code) && at.next !== FIRST_PAGE) {
    scan.failure = page;
    return pageUnread(ports, context, resumable(at), page.failure);
  }
  return RETRYABLE.has(code) || code === "unauthorized"
    ? Promise.resolve(page)
    : pageUnread(ports, context, at, page.failure);
}

async function prepareAsks(
  ports: RedrivePorts,
  context: UnitContext,
  at: RedriveProgress,
): Promise<Step> {
  const pending = await toAsk(ports, context, at);
  if (!pending.ok) return pending;
  return ok({
    progress: {
      ...at,
      next: null,
      seen: {},
      ...pending.value,
    },
    done: false,
  });
}

/**
 * An unfinished scan is recorded, and the run asks for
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
  return prepareAsks(ports, context, { ...at, unread: true });
}

/** `seen` with `recent` added, newest first, so a GUID's first attempt seen is its newest. */
function gather(
  seen: Readonly<Record<string, Seen>>,
  recent: readonly Attempt[],
): Record<string, Seen> {
  const gathered: Record<string, Seen> = Object.assign(
    Object.create(null),
    seen,
  );
  for (const attempt of recent) {
    const known = gathered[attempt.guid];
    const redelivered = attempt.redelivery ? [attempt.id] : [];
    const origin = originalAt(attempt);
    gathered[attempt.guid] =
      known === undefined
        ? [
            attempt.id,
            !attempt.ok,
            redelivered,
            origin,
            attempt.at,
            !attempt.redelivery,
            attempt.installation,
          ]
        : [
            known[0],
            known[1],
            [...new Set([...known[2], ...redelivered])],
            origin === null ? known[3] : Math.min(known[3] ?? origin, origin),
            known[4],
            known[5] || !attempt.redelivery,
            known[6],
          ];
  }
  return gathered;
}

/** The redeliveries of one GUID: those read, or those the job asked for when the log shows fewer. */
function redeliveriesOf(
  read: readonly string[],
  asked: Asked | undefined,
): number {
  return Math.max(read.length, asked?.[0] ?? 0);
}

/**
 * The GUIDs whose newest attempt failed, under the redelivery cap, that
 * the directory's index does not hold; one at the cap is recorded as
 * given up. One whose redeliveries cannot all be counted yet is carried.
 */
async function toAsk(
  ports: RedrivePorts,
  context: UnitContext,
  at: RedriveProgress,
): Promise<
  Outcome<
    { pending: Ask[]; carried: Record<string, Seen>; expired: number },
    string
  >
> {
  const cutoff = ports.clock.now() - SWEEP_MS;
  const since = Math.max(at.since, cutoff);
  const candidates = Object.entries(mergeSeen(at.carried, at.seen)).filter(
    ([guid, [id, failedLast, , , newestAt]]) =>
      failedLast && notYetAsked(own(at.asked, guid), id, newestAt),
  );
  const held = await admittedGuids(
    ports,
    context,
    candidates.map(([guid]) => guid),
  );
  if (!held.ok) return held;
  const pending: Ask[] = [];
  const carried: [string, Seen][] = [];
  let expired = 0;
  for (const [guid, seen] of candidates) {
    const [id, , redeliveryIds, readAt, newestAt, originalRead, installation] =
      seen;
    const asked = own(at.asked, guid);
    const original = readAt ?? asked?.[1] ?? null;
    if (held.value.has(guid) || original === null) continue;
    if (original < cutoff) {
      expired++;
      continue;
    }
    if (newestAt < since) continue;
    const redeliveries = redeliveriesOf(redeliveryIds, asked);
    if (redeliveries >= MOST_REDELIVERIES)
      ports.observability.event(context, {
        name: "hub.webhook.redrive-given-up",
        at: ports.clock.now(),
        fields: { delivery: guid, redeliveries },
      });
    else if (!originalRead) carried.push([guid, seen]);
    else
      pending.push([id, guid, original, newestAt, redeliveryIds, installation]);
  }
  // Give newer original deliveries priority, even when an older one just retried.
  pending.sort((left, right) => right[2] - left[2]);
  return ok({ pending, carried: Object.fromEntries(carried), expired });
}

async function admittedGuids(
  ports: RedrivePorts,
  context: UnitContext,
  guids: readonly string[],
): Promise<Outcome<Set<string>, string>> {
  const held = new Set<string>();
  for (let from = 0; from < guids.length; from += ADMITTED_READ) {
    const admitted = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      readAdmittedDeliveries,
      {
        source: "github",
        deliveryIds: guids.slice(from, from + ADMITTED_READ),
      },
    );
    if (!admitted.ok) return admitted;
    for (const guid of admitted.value) held.add(guid);
  }
  return ok(held);
}
