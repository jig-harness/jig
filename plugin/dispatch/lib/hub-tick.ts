/** The optional hub session for one dispatcher tick. Local reads remain available throughout. */
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { BUDGET_COUNTS_CAPABILITY } from "../../hub/core/budget-counts.ts";
import {
  LINEAR_QUEUES_CAPABILITY,
  OWNER_LEASES_CAPABILITY,
  linearTeams,
  REPORT_BUSY_CODE,
} from "../../hub/core/host-wire.ts";
import { callHub } from "../../hub/host/client.ts";
import {
  readHubCredentials,
  rotateHubCredentials,
} from "../../hub/host/credentials.ts";
import {
  type HubReadSlot,
  readSlots,
  validRevision,
} from "../../hub/host/held.ts";
import { refusedLines } from "../../hub/host/line-parts.ts";
import {
  hostIncarnation,
  hostReportObservations,
  reportHostTick,
  stageHostReportObservations,
} from "../../hub/host/report.ts";
import { hubVersion } from "../../hub/host/version.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { errnoCode, swallow } from "../../shared/errors.ts";
import type { OutboundFailure } from "../../shared/outbound/failure.ts";
import type { FallbackCounts } from "../../shared/outbound/fallback-share.ts";
import { log } from "../../shared/log.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import {
  type HubReportCounts,
  stateRoot,
  type TickReceipt,
} from "../receipts.ts";
import {
  helloFallbackCounts,
  hubRetryPath,
  keepFallbackCounts,
  useFallbackCounts,
} from "./hub-budget-counts.ts";
import {
  answeredClaims,
  helloClaims,
  noteRenewal,
  startClaims,
  type TickClaims,
} from "./hub-tick-claims.ts";
import type { AnsweredClaim } from "../../hub/host/renew.ts";
import type { ReadRecord } from "./launches.ts";
import {
  attachOwnerSession,
  matchingEnrollment,
  ownerAuthority,
  ownerTickSetup,
  sayOwnerHello,
  type OwnerAuthority,
  type OwnerTickOptions,
} from "./hub-owner.ts";
import type { MachineConfig } from "./machine-config.ts";
import type { TickBound } from "./sources/bounded.ts";

const CALL_MS = 2_000;
const TICK_MS = 10_000;
/** Time for the two rounds of world reads, with repositories read concurrently. */
const WORLD_READ_MS = 2 * CALL_MS;
const CONTINUATION_MS = 2 * CALL_MS;
const RETRY_MS = 60_000;
const HUB_NEED_MS = 30 * 60_000;
const REPORT_RETRIES = 2;

type HubStatus = NonNullable<TickReceipt["hub"]>;

interface Failure {
  since: number;
  retryAt: number;
  code: string;
}

interface Hello {
  knownIncarnation: boolean;
  acknowledgement: number;
  repositories: string[];
  queues: string[];
  /** What the hub serves beside reports, including `read-v1` for world-view reads. */
  capabilities: string[];
  /** How many enrolled hosts share each service's budget; `null` from a hub that does not count them. */
  budgets: FallbackCounts | null;
  /** What the hub made of each claim this `hello` replayed; absent from a hub that keeps no claims. */
  claims?: readonly AnsweredClaim[];
  credential?: string;
  expiresAt?: number;
}

/** The most targets one `read` names (`plugin/hub/core/world-host-read.ts`). */
export const HUB_READ_TARGETS = 50;

/**
 * A read of the hub's copy of a Linear queue (`hub-tracker.ts`): the teams
 * its application sees, or one team's rows assigned to `assignees` (user
 * ids) in `states` (state names). Asked only of a hub whose `hello` names
 * `LINEAR_QUEUES_CAPABILITY`.
 */
export type HubQueueTarget =
  | { kind: "teams" }
  | {
      kind: "queue-rows";
      queue: string;
      assignees: readonly string[];
      states: readonly string[];
    };

/** One target a host's `read` names (`plugin/hub/core/world-host-read.ts`). */
export type HubReadTarget =
  | { kind: "repo"; repository: string }
  | { kind: "pull"; repository: string; pull: number }
  | { kind: "issue"; repository: string; issue: number }
  | HubQueueTarget;

function isQueueTarget(target: HubReadTarget): target is HubQueueTarget {
  return target.kind === "teams" || target.kind === "queue-rows";
}

export type {
  HubHeld,
  HubHeldFact,
  HubReadSlot,
} from "../../hub/host/held.ts";
export { readSlots } from "../../hub/host/held.ts";

export interface HubTick extends OwnerAuthority {
  status(): HubStatus | undefined;
  observe<T>(work: () => Promise<T>): Promise<T>;
  /**
   * The hub's copy of each of one repository's `targets` (at most `HUB_READ_TARGETS`),
   * confirmed by a read no earlier than `notOlderThan` (epoch
   * milliseconds). The hub can use the stricter `activeNotOlderThan` to decide
   * when to refresh its active targets. Null entries name absent or stale
   * copies. String entries mark copies deferred to another page or too large
   * for an answer on their own. A failed call or exhausted read deadline
   * returns null. The `merges` part is answered in pages from a pool
   * (`hub-forge.ts`), so each page asks with a call budget of its own from
   * when it runs, not the round's shared deadline; its failure is its own: it
   * holds no later read of the repository's other part and leaves the
   * receipt's hub status alone, is answered from the copy alone (the hub
   * reads nothing through for it) and ends with the tick's `bound`. A
   * `continuation` asks again for deferred copies, in a window of its own.
   */
  read(
    targets: readonly HubReadTarget[],
    notOlderThan: number,
    activeNotOlderThan?: number,
    part?: "merges",
    bound?: TickBound,
    continuation?: boolean,
  ): Promise<HubReadSlot[] | null>;
  /**
   * Why the last `read` of `part` (the open pull requests' and the
   * repository's reads by default) naming `target` (`pull:<n>`, `issue:<n>`
   * or `repo`) of `repository` left it without a copy inside its bound, or
   * answered it stale: the copy the hub holds and the cause its answer gave
   * (`unheldReasons`). Undefined for a target answered fresh or never asked
   * in that part: a merges read never answers for an open-pull read.
   */
  unheld?(
    repository: string,
    target: string,
    part?: "merges",
  ): string | undefined;
  /**
   * Send the host's report queue, and put how it moved on `receipt`. A drain
   * the tick's send window cuts short is deferred, and a failed report or a
   * failure staging the tick's observations is recorded as
   * `receipt.hubReportFailure`: neither sets the tick's hub status or
   * holds the hub off the next ticks' reads, which only a failed `hello` or
   * read does.
   */
  report(receipt?: TickReceipt): Promise<void>;
  /**
   * The tick's hub claim session, for `records.shared: hub`: absent when the
   * machine shares on the forge, the hub did not answer `hello`, or it does
   * not serve claims.
   */
  claims?: TickClaims;
}

/** The targets of a read as its failure's log names them. */
function targetNames(targets: readonly HubReadTarget[]): string[] {
  return targets.map((one) =>
    one.kind === "repo"
      ? one.kind
      : one.kind === "teams"
        ? "linear-teams"
        : one.kind === "queue-rows"
          ? `rows:${one.queue.toUpperCase()}`
          : `${one.kind}:${one.kind === "pull" ? one.pull : one.issue}`,
  );
}

/**
 * The shared scope key of a homogeneous `targets` batch, or null when empty
 * or mixed across repositories or target families.
 */
function batchScope(
  targets: readonly HubReadTarget[],
): { readonly kind: "repo" | "queue"; readonly key: string } | null {
  const first = targets[0];
  if (first === undefined) return null;
  if (isQueueTarget(first)) {
    if (!targets.every(isQueueTarget)) return null;
    if (first.kind === "teams")
      return targets.every((one) => one.kind === "teams")
        ? { kind: "queue", key: "linear:teams" }
        : null;
    const queue = first.queue.toUpperCase();
    return targets.every(
      (one) => one.kind === "queue-rows" && one.queue.toUpperCase() === queue,
    )
      ? { kind: "queue", key: `linear:${queue}` }
      : null;
  }
  const repository = first.repository;
  return targets.every(
    (one) => !isQueueTarget(one) && one.repository === repository,
  )
    ? { kind: "repo", key: repository }
    : null;
}

/** What a hub answer's `failures` entry's `cause` says of the copy's refresh. */
const CAUSES: Readonly<Record<string, string>> = {
  "refresh-late":
    "its refresh did not finish inside the call, so the hub reads it in the background",
  "read-through-budget":
    "the hub's read-through allowance for the minute is spent, so it reads it in the background",
  "refresh-in-flight": "another read of it is in flight",
  "refresh-pending": "a background read of it is already scheduled",
};

/** What the entry's `cause` says when its `marked: false` says the background read was never scheduled. */
const UNMARKED_CAUSES: Readonly<Record<string, string>> = {
  "refresh-late":
    "its refresh did not finish inside the call, and the hub could not schedule a background read of it",
  "read-through-budget":
    "the hub's read-through allowance for the minute is spent, and the hub could not schedule a background read of it",
};

/** One `failures` entry of a read's answer, as the tick reads it. */
interface FailureNote {
  code: string;
  cause?: string;
  /** False when the hub's mark scheduling the background read failed. */
  marked?: false;
}

/** The `failures` entries of a read's answer by target index, malformed ones left out. */
function failuresOf(
  body: Record<string, unknown>,
  count: number,
): Map<number, FailureNote> {
  const failures = new Map<number, FailureNote>();
  if (!Array.isArray(body.failures)) return failures;
  for (const entry of body.failures as unknown[]) {
    if (
      !isMapping(entry) ||
      !validRevision(entry.index) ||
      entry.index >= count ||
      typeof entry.code !== "string"
    )
      continue;
    failures.set(entry.index, {
      code: entry.code,
      ...(typeof entry.cause === "string" ? { cause: entry.cause } : {}),
      ...(entry.marked === false ? { marked: false as const } : {}),
    });
  }
  return failures;
}

/**
 * Why the hub's answer `body` to a read of `targets` leaves each target
 * without a copy confirmed since `notOlderThan`, or answers it stale, by
 * target name: when the copy it holds was confirmed, and the cause of its
 * `failures` entry (`plugin/hub/core/world-host-read.ts`). A target answered
 * fresh, deferred or oversized has none.
 */
export function unheldReasons(
  body: unknown,
  targets: readonly HubReadTarget[],
  notOlderThan: number,
): Map<string, string> {
  const reasons = new Map<string, string>();
  if (!isMapping(body) || !Array.isArray(body.targets)) return reasons;
  const slots = body.targets as unknown[];
  const failures = failuresOf(body, slots.length);
  const names = targetNames(targets);
  for (const [index, name] of names.entries()) {
    const reason = unheldReason(
      slots[index],
      failures.get(index),
      notOlderThan,
    );
    if (reason !== null) reasons.set(name, reason);
  }
  return reasons;
}

/** Why one answer `slot`, with its `failures` entry, is unheld; null for one answered fresh, deferred or oversized. */
function unheldReason(
  slot: unknown,
  failure: FailureNote | undefined,
  notOlderThan: number,
): string | null {
  if (typeof slot === "string") return null;
  const confirmedAt = isMapping(slot) ? slot.confirmedAt : undefined;
  const held = validRevision(confirmedAt) ? confirmedAt : null;
  if (failure === undefined && held !== null && held >= notOlderThan)
    return null;
  const copy =
    held === null
      ? "the hub holds no copy of it"
      : `its copy was confirmed at ${isoFromMs(held)}, outside the bound`;
  if (failure === undefined) return copy;
  return `${copy}; ${failureText(failure)}`;
}

/** What a `failures` entry says of its copy's refresh: its cause, unless its mark failed, else its code. */
function failureText({ code, cause = "", marked }: FailureNote): string {
  const unmarked = marked === false ? UNMARKED_CAUSES[cause] : undefined;
  return unmarked ?? CAUSES[cause] ?? `its refresh failed (${code})`;
}

/**
 * Why each target a tick's reads left unheld, by read part, repository and
 * target. Each part keeps its own reasons, so the merges' reads and the open
 * pull requests' reads, which run concurrently and may name the same pull
 * request, never overwrite or forget each other's, whichever finishes first.
 */
export function unheldBook() {
  const reasons = new Map<string, string>();
  const key = (
    part: "merges" | undefined,
    repository: string,
    target: string,
  ) => `${part ?? "open"} ${repository.toLowerCase()} ${target}`;
  return {
    /** Keep why the answer `body` left each of `targets` unheld; forget a reason a target answered fresh. */
    remember(
      repository: string,
      targets: readonly HubReadTarget[],
      body: unknown,
      notOlderThan: number,
      part: "merges" | undefined,
    ): void {
      const found = unheldReasons(body, targets, notOlderThan);
      for (const name of targetNames(targets)) {
        const reason = found.get(name);
        const at = key(part, repository, name);
        if (reason === undefined) reasons.delete(at);
        else reasons.set(at, reason);
      }
    },
    /** Name `reason`, a failed read's, for each of `targets`. */
    failed(
      repository: string,
      targets: readonly HubReadTarget[],
      reason: string,
      part: "merges" | undefined,
    ): void {
      for (const name of targetNames(targets))
        reasons.set(key(part, repository, name), reason);
    },
    get(
      repository: string,
      target: string,
      part?: "merges",
    ): string | undefined {
      return reasons.get(key(part, repository, target));
    },
  };
}

/** The capabilities a hello answer names; one that names none accepts only the first report kinds. */
function capabilitiesOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((name: unknown): name is string => typeof name === "string")
    : [];
}

function readHello(body: unknown): Hello | null {
  if (
    !isMapping(body) ||
    typeof body.knownIncarnation !== "boolean" ||
    !validRevision(body.acknowledgement) ||
    !Array.isArray(body.repositories) ||
    !body.repositories.every((repo: unknown) => typeof repo === "string")
  )
    return null;
  const {
    knownIncarnation,
    acknowledgement,
    repositories,
    credential,
    expiresAt,
  } = body;
  const capabilities = capabilitiesOf(body.capabilities);
  const queues = capabilitiesOf(body.queues);
  const budgets = capabilities.includes(BUDGET_COUNTS_CAPABILITY)
    ? helloFallbackCounts(body.budgets)
    : null;
  const claims = answeredClaims(body.claims);
  if (claims === null) return null;
  const base: Hello = {
    knownIncarnation,
    acknowledgement,
    repositories,
    queues,
    capabilities,
    budgets,
    ...(claims.length === 0 ? {} : { claims }),
  };
  if (credential === undefined && expiresAt === undefined) return base;
  if (
    typeof credential !== "string" ||
    credential.length === 0 ||
    !validRevision(expiresAt) ||
    expiresAt <= currentMs()
  )
    return null;
  return { ...base, credential, expiresAt };
}

function readFailure(path: string): Failure | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      isMapping(value) &&
      validRevision(value.since) &&
      validRevision(value.retryAt) &&
      typeof value.code === "string"
    )
      return { since: value.since, retryAt: value.retryAt, code: value.code };
  } catch (error) {
    if (errnoCode(error) !== "ENOENT")
      swallow(error, "an unreadable hub retry record allows a fresh probe");
  }
  return undefined;
}

function keepFailure(path: string, failure: Failure): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(failure), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, path);
  } catch (error) {
    swallow(error, "an unwritable hub retry record does not hold a local tick");
    try {
      rmSync(temporary, { force: true });
    } catch (cleanup) {
      swallow(
        cleanup,
        "the next hub probe ignores this private temporary file",
      );
    }
  }
}

/** What a tick tells its hub session beside the machine file. */
export interface HubTickOptions extends OwnerTickOptions {
  /** Whether the tick applies: a preview reads its hub but declares no slots, replays nothing and renews nothing. */
  apply?: boolean;
  /** The host's launch records as read at tick start, for renewing or ending held hub claims. */
  launches?: readonly ReadRecord[];
}

function unreadableEnrollment(reason: string): HubTick {
  log.warn("the dispatcher could not read its hub enrollment", { reason });
  const status = {
    since: isoFromMs(currentMs()),
    code: "credentials-unavailable",
  };
  return {
    status: () => status,
    owner: () => false,
    permitOwner: () => async () => false,
    observe: (work) => work(),
    read: async () => null,
    report: async () => undefined,
  };
}

export async function beginHubTick(
  machine: MachineConfig | null,
  options: HubTickOptions = {},
): Promise<HubTick | undefined> {
  if (machine === null) return undefined;
  // A file edit alone does not remove a pinned enrollment. Leaving clears both.
  const credentials = readHubCredentials();
  const enrollment = machine.hub ?? (credentials.ok ? credentials.value : null);
  if (!credentials.ok && enrollment === null)
    return unreadableEnrollment(credentials.failure.reason);
  if (enrollment === null) return undefined;
  const target = enrollment;
  const { bound, launches = [] } = options;
  const applies = options.apply ?? options.launches !== undefined;
  const root = stateRoot();
  const path = hubRetryPath(root, target.fingerprint);
  let failure = readFailure(path);
  // The first `hello` after the hub was unreachable replays the claims held.
  const asked = helloClaims(
    machine,
    root,
    failure !== undefined,
    launches,
    applies,
  );
  let firstReadFailure: HubStatus | undefined;
  let sizeFailure: HubStatus | undefined;
  let answeredRead = false;
  let firstFailure = failure?.since;
  const status = (): HubStatus | undefined =>
    failure === undefined
      ? (firstReadFailure ?? (answeredRead ? undefined : sizeFailure))
      : {
          since: isoFromMs(failure.since),
          code: failure.code,
          ...(currentMs() - failure.since >= HUB_NEED_MS
            ? { needsAttention: true }
            : {}),
        };

  function stop(code: string): void {
    const now = currentMs();
    failure = {
      since: firstFailure ?? now,
      retryAt: now + randomInt(RETRY_MS + 1),
      code,
    };
    keepFailure(path, failure);
  }

  const machinePath = machine.path;
  const currentEnrollment = matchingEnrollment(target, credentials);
  const { inventory, tracked, proofs, scope } = await ownerTickSetup(
    machine,
    root,
    currentEnrollment,
    options,
  );
  const observations = hostReportObservations(scope.repositories);
  // A failure staging the tick's observations is a local fault: it reaches
  // the receipt as `hubReportFailure` and neither sets the tick's hub status
  // nor holds the hub off the next ticks' reads.
  let stagingFailure: { code: string; reason: string } | undefined;
  const observe: HubTick["observe"] = async (work) => {
    try {
      return await observations.run(work);
    } finally {
      const staged = stageHostReportObservations(root, observations.records);
      if (!staged.ok) {
        console.error(
          `jig dispatch: could not stage hub observations: ${staged.failure.reason}`,
        );
        stagingFailure ??= {
          code: staged.failure.code,
          reason: staged.failure.reason,
        };
      }
    }
  };
  const local: HubTick = {
    status,
    ...ownerAuthority(undefined, proofs, tracked),
    observe,
    read: () => Promise.resolve(null),
    unheld: () => undefined,
    report: async (receipt) => {
      const reported = await reportHostTick(
        root,
        { offlineRepositories: scope.repositories },
        undefined,
        receipt === undefined
          ? undefined
          : (counts) => {
              receipt.hubReport = counts;
            },
        { reportedBy: receipt?.runId },
      );
      if (!reported.ok) {
        const { code, reason, cause } = reported.failure;
        console.error(
          `jig dispatch: hub report failed: ${reason}`,
          ...(cause === undefined ? [] : [cause]),
        );
        if (receipt !== undefined) receipt.hubReportFailure = { code, reason };
      } else if (receipt !== undefined && stagingFailure !== undefined) {
        receipt.hubReportFailure = stagingFailure;
      }
    },
  };
  // While the hub does not answer, the host reads for itself with its part
  // of each shared budget: its share divided by the last count `hello` gave.
  const fallBack = (): HubTick => {
    useFallbackCounts(root, target.fingerprint, true);
    return local;
  };
  if (failure !== undefined && currentMs() < failure.retryAt) return fallBack();
  let spent = 0;
  let hello: Hello;
  let ownership: Pick<HubTick, "owner" | "permitOwner"> = local;
  if (currentEnrollment === null) {
    log.warn("the dispatcher could not use its hub enrollment", {
      reason: credentials.ok
        ? "there are no credentials for the pinned hub in the dispatch state"
        : credentials.failure.reason,
    });
    stop("credentials-unavailable");
    return fallBack();
  }
  const enrolled = currentEnrollment;
  let credential = enrolled.credential;

  // The tick's report pages share one send window, beside the world reads.
  const remaining = () => TICK_MS - WORLD_READ_MS - spent;
  async function timed<T>(work: () => Promise<T>): Promise<T> {
    const began = performance.now();
    try {
      return await work();
    } finally {
      spent += Math.ceil(performance.now() - began);
    }
  }

  async function sayHello(body: unknown): Promise<unknown> {
    const answer = await timed(() =>
      callHub<unknown>(target, "hello", body, {
        credential,
        timeoutMs: Math.min(CALL_MS, remaining()),
      }),
    );
    if (answer.ok) return answer.value.body;
    stop(answer.failure.protocolCode ?? answer.failure.code);
    return null;
  }

  async function connect(): Promise<Hello | null> {
    const body = {
      incarnation: hostIncarnation(root),
      ...hubVersion(),
      ...scope,
      capabilities: ["report-v1", OWNER_LEASES_CAPABILITY],
      ...asked.fields,
    };
    const { answer, began } = await sayOwnerHello(
      inventory,
      machinePath,
      body,
      sayHello,
      proofs,
    );
    const parsed = readHello(answer);
    if (parsed === null) {
      if (failure === undefined) stop("invalid-hello");
      return null;
    }
    if (parsed.credential !== undefined && parsed.expiresAt !== undefined) {
      const updated = rotateHubCredentials(
        enrolled,
        parsed.credential,
        parsed.expiresAt,
      );
      if (!updated.ok) {
        stop("credentials-unwritable");
        return null;
      }
      credential = updated.value.credential;
    }
    const session = attachOwnerSession({
      root,
      target,
      host: enrolled.host,
      credential,
      capable: parsed.capabilities.includes(OWNER_LEASES_CAPABILITY),
      answer,
      began,
      connected: () => failure === undefined,
      canRenew: () => firstReadFailure?.code !== "unreachable",
      stop,
    });
    if (!session.ok) {
      stop(session.failure.code);
      return null;
    }
    ownership = ownerAuthority(session.value, proofs, tracked);
    return {
      ...parsed,
      repositories: parsed.repositories.filter((repo) =>
        scope.repositories.includes(repo),
      ),
    };
  }

  let reportFailure: { code: string; reason: string } | undefined;
  let reportRetries = REPORT_RETRIES;
  /**
   * Send one report page with its full per-call deadline, or defer it when
   * what is left of the send window cannot hold one; the hub's busy answer
   * is waited out while the window holds the wait and another call.
   */
  async function sendPage(
    page: unknown,
  ): Promise<{ body: unknown } | "deferred" | null> {
    for (;;) {
      if (remaining() < CALL_MS) return "deferred";
      const answer = await timed(() =>
        callHub<unknown>(target, "report", page, {
          credential,
          timeoutMs: CALL_MS,
        }),
      );
      if (answer.ok) return { body: answer.value.body };
      const { protocolCode, code, reason, retryAfterMs } = answer.failure;
      if (protocolCode !== REPORT_BUSY_CODE || retryAfterMs === undefined) {
        reportFailure = { code: protocolCode ?? code, reason };
        return null;
      }
      if (reportRetries === 0 || retryAfterMs + CALL_MS > remaining())
        return "deferred";
      reportRetries--;
      await timed(() => Bun.sleep(retryAfterMs));
    }
  }

  // The merges' failures are theirs alone: they leave the receipt's hub status.
  function noteReadFailure(
    repository: string,
    targets: readonly HubReadTarget[],
    began: number,
    { protocolCode, code, reason }: OutboundFailure & { protocolCode?: string },
    part: "merges" | undefined,
  ): null {
    const status = {
      since: isoFromMs(currentMs()),
      code: protocolCode ?? code,
    };
    if (part === undefined && code !== "local-contention") {
      if (code === "too-costly") sizeFailure ??= status;
      else firstReadFailure ??= status;
    }
    log.warn("the hub read failed, so this part is read directly", {
      repository,
      targets: targetNames(targets),
      elapsedMs: Math.ceil(performance.now() - began),
      reason,
    });
    unheld.failed(repository, targets, reason, part);
    return null;
  }

  function recordSlots(
    slots: HubReadSlot[] | null,
    part: "merges" | undefined,
  ): HubReadSlot[] | null {
    if (part !== undefined) return slots;
    if (slots === null)
      firstReadFailure ??= {
        since: isoFromMs(currentMs()),
        code: "invalid-read",
      };
    else if (slots.some((slot) => slot !== null && typeof slot !== "string"))
      answeredRead = true;
    return slots;
  }

  // Why each target a read left unheld was, by read part, repository and target.
  const unheld = unheldBook();
  // Each round has an elapsed-time deadline per repository. The
  // clone and the direct reads between them do not spend this budget.
  const readDeadlines = new Map<string, number>();
  /** What is left at `began` of the deadline `targets`' round shares for their repository. */
  function roundTimeLeft(
    targets: readonly HubReadTarget[],
    scopeKey: string,
    began: number,
    continuation: boolean | undefined,
  ): number {
    const first = targets[0]?.kind;
    const round =
      first === "repo"
        ? "repository"
        : first === "issue"
          ? "issues"
          : first === "teams" || first === "queue-rows"
            ? first
            : "pulls";
    // A repository's or queue's slow read must not spend another's allowance.
    const deadlineKey = `${continuation ? `continuation:${round}` : round}:${scopeKey}`;
    const deadline =
      readDeadlines.get(deadlineKey) ??
      began + (continuation ? CONTINUATION_MS : CALL_MS);
    readDeadlines.set(deadlineKey, deadline);
    return Math.floor(deadline - began);
  }
  const queueBatchAllowed = (targets: readonly HubReadTarget[]): boolean => {
    if (!hello.capabilities.includes(LINEAR_QUEUES_CAPABILITY)) return false;
    const approvedTeams = linearTeams({ queues: hello.queues });
    return (
      approvedTeams.length > 0 &&
      targets.every(
        (target) =>
          target.kind !== "queue-rows" ||
          approvedTeams.includes(target.queue.toUpperCase()),
      )
    );
  };
  async function read(
    targets: readonly HubReadTarget[],
    notOlderThan: number,
    activeNotOlderThan?: number,
    part?: "merges",
    bound?: TickBound,
    continuation?: boolean,
  ): Promise<HubReadSlot[] | null> {
    const batch = batchScope(targets);
    if (
      batch === null ||
      targets.length > HUB_READ_TARGETS ||
      !hello.capabilities.includes("read-v1")
    )
      return null;
    if (
      batch.kind === "repo"
        ? !hello.repositories.includes(batch.key)
        : !queueBatchAllowed(targets)
    )
      return targets.map(() => null);
    const began = performance.now();
    // Merge pages queue behind the merges' pool (`hub-forge.ts`), so a page's
    // call budget starts when it runs: the round's shared deadline would
    // expire while a page still waits for a slot and leave it answered null.
    // The tick's bound still caps every call.
    const timeoutMs = Math.min(
      part === "merges"
        ? continuation
          ? CONTINUATION_MS
          : CALL_MS
        : roundTimeLeft(targets, batch.key, began, continuation),
      bound === undefined
        ? Number.POSITIVE_INFINITY
        : Math.floor(bound.deadline - currentMs()),
    );
    if (timeoutMs <= 0 || bound?.signal.aborted === true) return null;
    const answer = await callHub<unknown>(
      target,
      "read",
      {
        targets,
        notOlderThan,
        activeNotOlderThan,
        ...(part === "merges" ? { copyOnly: true } : {}),
      },
      {
        credential,
        timeoutMs,
        ...(bound === undefined ? {} : { signal: bound.signal }),
        // The merges' failures hold only the merges' later reads.
        readRepository: part === undefined ? batch.key : `${batch.key}#${part}`,
      },
    );
    if (!answer.ok)
      return noteReadFailure(batch.key, targets, began, answer.failure, part);
    unheld.remember(batch.key, targets, answer.value.body, notOlderThan, part);
    return recordSlots(
      readSlots(answer.value.body, targets.length, notOlderThan),
      part,
    );
  }

  // Allow the one probe after the retry time while keeping the original failure time.
  failure = undefined;
  try {
    const connected = await connect();
    if (connected === null) return fallBack();
    hello = connected;
    try {
      rmSync(path, { force: true });
    } catch (error) {
      swallow(
        error,
        "the stale hub retry record permits a probe after its cooldown",
      );
    }
    firstFailure = undefined;
    keepFallbackCounts(root, target.fingerprint, hello.budgets);
    useFallbackCounts(root, target.fingerprint, false);
  } catch (error) {
    swallow(
      error,
      "the hub could not start a session, so dispatch stays local",
    );
    stop("hello-unavailable");
    return fallBack();
  }

  // A preview claims nothing: declaring slots and restoring, renewing or
  // ending a lease are all writes, and a preview applies none of them.
  const { renewal, ...started } = applies
    ? await startClaims(asked, hello, {
        target,
        credential,
        root,
        budget: {
          left: () => TICK_MS - spent,
          spend: (ms) => {
            spent += ms;
          },
        },
        stop,
        signal: bound?.signal,
      })
    : {};

  return {
    status,
    ...ownership,
    observe,
    read,
    unheld: unheld.get,
    ...started,
    async report(receipt) {
      noteRenewal(receipt, renewal);
      const measured = (counts: HubReportCounts) => {
        if (receipt !== undefined) receipt.hubReport = counts;
      };
      const reported = await reportHostTick(
        root,
        hello,
        async (page) => {
          const sent = await sendPage(page);
          if (sent === "deferred") {
            console.warn(
              "jig dispatch: the hub report drain is deferred to a later tick",
            );
            return "deferred";
          }
          if (sent === null) return null;
          if (
            isMapping(sent.body) &&
            validRevision(sent.body.acknowledgement)
          ) {
            const refused = refusedLines(sent.body.refused);
            if (refused !== null)
              return {
                acknowledgement: sent.body.acknowledgement,
                refused,
              };
          }
          reportFailure = {
            code: "invalid-acknowledgement",
            reason: "the hub's report answer carries no valid acknowledgement",
          };
          return null;
        },
        measured,
        // The tick's receipt file records the counts, so the pending loss
        // the byte bound counted is cleared only once that file is written.
        { reportedBy: receipt?.runId },
      );
      // A sending failure and the queue's own (a record passed over for its
      // size, a local fault) can both happen in one tick: log each.
      if (reportFailure !== undefined)
        console.error(
          `jig dispatch: hub report failed: ${reportFailure.reason}`,
        );
      if (!reported.ok) {
        const { code, reason, cause } = reported.failure;
        console.error(
          `jig dispatch: hub report failed: ${reason}`,
          ...(cause === undefined ? [] : [cause]),
        );
        reportFailure ??= { code, reason };
      }
      const failure = reportFailure ?? stagingFailure;
      if (receipt !== undefined && failure !== undefined)
        receipt.hubReportFailure = failure;
    },
  };
}
