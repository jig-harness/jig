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
 * page), back to 3 days before it started. Every attempt of one delivery
 * shares its GUID; a GUID whose newest attempt in the log succeeded, or
 * that the directory's index of admitted ids holds (an attempt the hub
 * admitted and GitHub saw fail, a 429 among them, or one admitted by an
 * earlier redelivery), is left alone, and each other is asked for once a
 * run (`POST /app/hook/deliveries/{id}/attempts`). The page it reads next
 * and the GUIDs it has handled are its stored progress, so a stopped run
 * resumes from the page it was on. Every call goes through the outbound
 * port, the App's governed transport; these redelivery requests to the
 * App's own webhook are the only writes the hub sends to the forge.
 */
import { ok, type Outcome } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import { runJob } from "./jobs.ts";
import { DIRECTORY_PARTITION } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import type { JobHandler, SchedulingFailureCode } from "./scheduling.ts";
import type { UnitContext } from "./unit.ts";
import { readAdmittedDeliveries } from "./webhook-operations.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The redrive job's name. */
export const REDRIVE_JOB = "webhooks:redrive";
/** How often it runs. */
const REDRIVE_EVERY_MS = 10 * 60 * 1000;
/** How long GitHub keeps a delivery to send again. */
export const GITHUB_KEEPS_DELIVERIES_MS = 3 * DAY_MS;
/** How long one run may take, and its lease: shorter than the cadence, so runs never queue. */
const REDRIVE_TIMEOUT_MS = 5 * 60 * 1000;
/** The first page of the App's delivery log. */
export const FIRST_PAGE = "/app/hook/deliveries?per_page=100";
/** What the cost ledger counts the log's pages under. */
export const LIST_DELIVERIES_OPERATION = "GET /app/hook/deliveries";
/** What the cost ledger counts a redelivery under. */
const REDELIVER_OPERATION = "POST /app/hook/deliveries/{}/attempts";

/** Schedules the redrive job every 10 minutes. */
export function scheduleRedrive(
  ports: Pick<HubPorts, "scheduling">,
  context: UnitContext,
): Promise<Outcome<void, SchedulingFailureCode>> {
  return ports.scheduling.schedule(context, REDRIVE_JOB, {
    everyMs: REDRIVE_EVERY_MS,
  });
}

/** Where a run is: the page it reads next, how far back it looks, and the GUIDs it has handled. */
type RedriveProgress = {
  readonly next: string;
  readonly since: number;
  readonly handled: readonly string[];
};

/** One entry of the delivery log, as far as the job reads it. */
interface Attempt {
  readonly id: number;
  readonly guid: string;
  readonly ok: boolean;
  readonly at: number;
}

function attemptOf(value: unknown): Attempt | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as Record<string, unknown>;
  const at =
    typeof entry.delivered_at === "string"
      ? parseMs(entry.delivered_at)
      : Number.NaN;
  if (
    !Number.isSafeInteger(entry.id) ||
    typeof entry.guid !== "string" ||
    !Number.isFinite(at)
  )
    return null;
  return {
    id: entry.id as number,
    guid: entry.guid,
    ok: entry.status === "OK",
    at,
  };
}

export interface RedriveOptions {
  /** Whether the hub has a GitHub App to read the log as; without one, a run reports that and does nothing. */
  readonly configured: boolean;
  /** This run's holder id, for a test; a fresh random one when absent. */
  readonly holder?: string;
}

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
      (unit, progress) =>
        redrivePage(
          ports,
          unit,
          progress ?? {
            next: FIRST_PAGE,
            since: ports.clock.now() - GITHUB_KEEPS_DELIVERIES_MS,
            handled: [],
          },
        ),
    );
    return ran.ok ? ok(undefined) : ran;
  };
}

type RedrivePorts = Pick<
  HubPorts,
  "clock" | "observability" | "storage" | "outbound"
>;

/** A page's attempts within the run's window, and whether the page reached past it. */
function attemptsOf(
  body: unknown,
  since: number,
): { recent: Attempt[]; pastWindow: boolean } {
  const attempts = (Array.isArray(body) ? body : [])
    .map(attemptOf)
    .filter((attempt): attempt is Attempt => attempt !== null);
  const recent = attempts.filter((attempt) => attempt.at >= since);
  return { recent, pastWindow: recent.length < attempts.length };
}

/**
 * The failed attempts to consider, one per GUID not yet handled: newest
 * first, so a GUID's newest attempt decides it. Adds each GUID seen to
 * `handled`.
 */
function newlyFailed(recent: readonly Attempt[], handled: Set<string>) {
  const failed: Attempt[] = [];
  for (const attempt of recent) {
    if (handled.has(attempt.guid)) continue;
    handled.add(attempt.guid);
    if (!attempt.ok) failed.push(attempt);
  }
  return failed;
}

/** Asks GitHub to send again each of `failed` the directory's index does not hold; how many it asked for. */
async function redeliver(
  ports: RedrivePorts,
  context: UnitContext,
  failed: readonly Attempt[],
): Promise<Outcome<number, string>> {
  const admitted = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    readAdmittedDeliveries,
    { source: "github", deliveryIds: failed.map((attempt) => attempt.guid) },
  );
  if (!admitted.ok) return admitted;
  const held = new Set(admitted.value);
  let asked = 0;
  for (const attempt of failed.filter((one) => !held.has(one.guid))) {
    const sent = await ports.outbound.call(context, {
      system: "github",
      operation: REDELIVER_OPERATION,
      repository: null,
      read: false,
      method: "POST",
      path: `/app/hook/deliveries/${attempt.id}/attempts`,
    });
    if (!sent.ok) return sent;
    asked++;
  }
  return ok(asked);
}

/** One step: one page of the log read, and each delivery on it that needs one redelivered. */
async function redrivePage(
  ports: RedrivePorts,
  context: UnitContext,
  at: RedriveProgress,
): Promise<Outcome<{ progress: RedriveProgress; done: boolean }, string>> {
  const page = await ports.outbound.call(context, {
    system: "github",
    operation: LIST_DELIVERIES_OPERATION,
    repository: null,
    read: true,
    method: "GET",
    path: at.next,
  });
  if (!page.ok) return page;
  const { recent, pastWindow } = attemptsOf(page.value.body, at.since);
  const handled = new Set(at.handled);
  const asked = await redeliver(ports, context, newlyFailed(recent, handled));
  if (!asked.ok) return asked;
  if (asked.value > 0)
    ports.observability.event(context, {
      name: "hub.webhook.redelivered",
      at: ports.clock.now(),
      fields: { count: asked.value },
    });
  const next = page.value.next ?? null;
  const progress = {
    next: next ?? at.next,
    since: at.since,
    handled: [...handled],
  };
  return ok({ progress, done: next === null || pastWindow });
}
