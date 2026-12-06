/** The optional hub session for one dispatcher tick. Local reads remain available throughout. */
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  READ_DEFERRED,
  READ_OVERSIZED,
} from "../../hub/core/host-read-size.ts";
import { REPORT_BUSY_CODE } from "../../hub/core/host-wire.ts";
import { callHub } from "../../hub/host/client.ts";
import {
  readHubCredentials,
  rotateHubCredentials,
} from "../../hub/host/credentials.ts";
import { hubScope } from "../../hub/host/enrollment.ts";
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
import { log } from "../../shared/log.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import {
  type HubReportCounts,
  stateRoot,
  type TickReceipt,
} from "../receipts.ts";
import type { MachineConfig } from "./machine-config.ts";
import type { TickBound } from "./sources/bounded.ts";

const CALL_MS = 2_000;
const TICK_MS = 10_000;
/** Time for the two rounds of world reads, with repositories read concurrently. */
const WORLD_READ_MS = 2 * CALL_MS;
const CONTINUATION_MS = 2 * CALL_MS;
const RETRY_MS = 60_000;
const REPORT_RETRIES = 2;
const REPORT_DEFERRED = Symbol("report deferred");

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
  /** What the hub serves beside reports, including `read-v1` for world-view reads. */
  capabilities: string[];
  credential?: string;
  expiresAt?: number;
}

/** The most targets one `read` names (`plugin/hub/core/world-host-read.ts`). */
export const HUB_READ_TARGETS = 50;

/** One target a host's `read` names (`plugin/hub/core/world-host-read.ts`). */
export type HubReadTarget =
  | { kind: "repo"; repository: string }
  | { kind: "pull"; repository: string; pull: number }
  | { kind: "issue"; repository: string; issue: number };

/** One fact of the hub's copy as `read` answers it. */
export interface HubHeldFact {
  value: unknown;
  confirmedAt: number | null;
}

/** One target of the hub's copy as `read` answers it. */
export interface HubHeld {
  target: string;
  open: boolean;
  confirmedAt: number | null;
  facts: Record<string, HubHeldFact>;
}

export type HubReadSlot =
  | HubHeld
  | null
  | typeof READ_DEFERRED
  | typeof READ_OVERSIZED;

export interface HubTick {
  status(): HubStatus | undefined;
  observe<T>(work: () => Promise<T>): Promise<T>;
  /**
   * The hub's copy of each of one repository's `targets` (at most `HUB_READ_TARGETS`),
   * confirmed by a read no earlier than `notOlderThan` (epoch
   * milliseconds). The hub can use the stricter `activeNotOlderThan` to decide
   * when to refresh its active targets. Null entries name absent or stale
   * copies. String entries mark copies deferred to another page or too large
   * for an answer on their own. A failed call or exhausted read deadline
   * returns null. The `merges` part shares its round's deadline, but its
   * failure is its own: it holds no later read of the repository's other part
   * and leaves the receipt's hub status alone, is answered from the copy alone
   * (the hub reads nothing through for it) and ends with the tick's `bound`.
   * A `continuation` asks again for deferred copies, in a window of its own.
   */
  read(
    targets: readonly HubReadTarget[],
    notOlderThan: number,
    activeNotOlderThan?: number,
    part?: "merges",
    bound?: TickBound,
    continuation?: boolean,
  ): Promise<HubReadSlot[] | null>;
  /** Send the host's report queue, and put how it moved on `receipt`. */
  report(receipt?: TickReceipt): Promise<void>;
}

function heldTarget(value: unknown, notOlderThan: number): HubHeld | null {
  if (
    !isMapping(value) ||
    typeof value.target !== "string" ||
    typeof value.open !== "boolean" ||
    !isMapping(value.facts)
  )
    return null;
  const confirmedAt = validRevision(value.confirmedAt)
    ? value.confirmedAt
    : null;
  if (confirmedAt === null || confirmedAt < notOlderThan) return null;
  const facts: Record<string, HubHeldFact> = {};
  for (const [name, fact] of Object.entries(value.facts)) {
    if (!isMapping(fact) || !("value" in fact)) return null;
    facts[name] = {
      value: fact.value,
      confirmedAt: validRevision(fact.confirmedAt) ? fact.confirmedAt : null,
    };
  }
  return { target: value.target, open: value.open, confirmedAt, facts };
}

/** The targets of a read as its failure's log names them. */
function targetNames(targets: readonly HubReadTarget[]): string[] {
  return targets.map((one) =>
    one.kind === "repo"
      ? one.kind
      : `${one.kind}:${one.kind === "pull" ? one.pull : one.issue}`,
  );
}

function readSlots(
  body: unknown,
  count: number,
  notOlderThan: number,
): HubReadSlot[] | null {
  if (
    !isMapping(body) ||
    !Array.isArray(body.targets) ||
    body.targets.length !== count
  )
    return null;
  return body.targets.map((slot: unknown) =>
    slot === READ_DEFERRED || slot === READ_OVERSIZED
      ? slot
      : heldTarget(slot, notOlderThan),
  );
}

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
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
  if (credential === undefined && expiresAt === undefined)
    return { knownIncarnation, acknowledgement, repositories, capabilities };
  if (
    typeof credential !== "string" ||
    credential.length === 0 ||
    !validRevision(expiresAt) ||
    expiresAt <= currentMs()
  )
    return null;
  return {
    knownIncarnation,
    acknowledgement,
    repositories,
    capabilities,
    credential,
    expiresAt,
  };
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

export async function beginHubTick(
  machine: MachineConfig | null,
): Promise<HubTick | undefined> {
  if (machine === null || machine.hub === undefined) return undefined;
  const target = machine.hub;
  const root = stateRoot();
  const path = join(root, `hub-retry-${target.fingerprint}.json`);
  let failure = readFailure(path);
  let firstReadFailure: HubStatus | undefined;
  let sizeFailure: HubStatus | undefined;
  let answeredRead = false;
  let firstFailure = failure?.since;
  const status = (): HubStatus | undefined =>
    failure === undefined
      ? (firstReadFailure ?? (answeredRead ? undefined : sizeFailure))
      : { since: isoFromMs(failure.since), code: failure.code };

  function stop(code: string): void {
    const now = currentMs();
    failure = {
      since: firstFailure ?? now,
      retryAt: now + randomInt(RETRY_MS + 1),
      code,
    };
    keepFailure(path, failure);
  }

  const scope = hubScope(machine);
  const observations = hostReportObservations(scope.repositories);
  const observe: HubTick["observe"] = async (work) => {
    try {
      return await observations.run(work);
    } finally {
      const staged = stageHostReportObservations(root, observations.records);
      if (!staged.ok) {
        console.error(
          `jig dispatch: could not stage hub observations: ${staged.failure.reason}`,
        );
        if (failure === undefined) stop(staged.failure.code);
      }
    }
  };
  const local: HubTick = {
    status,
    observe,
    read: () => Promise.resolve(null),
    report: () => Promise.resolve(),
  };
  if (failure !== undefined && currentMs() < failure.retryAt) return local;
  let spent = 0;
  let hello: Hello;
  const credentials = readHubCredentials();
  if (
    !credentials.ok ||
    credentials.value === null ||
    credentials.value.url !== target.url ||
    credentials.value.fingerprint !== target.fingerprint
  ) {
    stop("credentials-unavailable");
    return local;
  }
  let credential = credentials.value.credential;

  const remaining = () => TICK_MS - WORLD_READ_MS - spent;
  let reportRetries = REPORT_RETRIES;
  async function send(
    call: "hello" | "report",
    body: unknown,
  ): Promise<unknown> {
    while (failure === undefined && remaining() > 0) {
      const began = performance.now();
      const answer = await callHub<unknown>(target, call, body, {
        credential,
        timeoutMs: Math.min(CALL_MS, remaining()),
      });
      spent += Math.ceil(performance.now() - began);
      if (answer.ok) return answer.value.body;
      const { protocolCode, code, retryAfterMs } = answer.failure;
      if (
        call !== "report" ||
        protocolCode !== REPORT_BUSY_CODE ||
        retryAfterMs === undefined
      ) {
        stop(protocolCode ?? code);
        return null;
      }
      if (reportRetries === 0 || retryAfterMs >= remaining())
        return REPORT_DEFERRED;
      reportRetries--;
      const waiting = performance.now();
      await Bun.sleep(retryAfterMs);
      spent += Math.ceil(performance.now() - waiting);
      if (remaining() <= 0) return REPORT_DEFERRED;
    }
    return call === "report" ? REPORT_DEFERRED : null;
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

  // Each round has an elapsed-time deadline per repository. The
  // clone and the direct reads between them do not spend this budget.
  const readDeadlines = new Map<string, number>();
  /** What is left at `began` of the deadline `targets`' round shares for their repository. */
  function roundTimeLeft(
    targets: readonly HubReadTarget[],
    repository: string,
    began: number,
    continuation: boolean | undefined,
  ): number {
    const round = targets[0]?.kind === "repo" ? "repository" : "pulls";
    // A repository's slow read must not spend another repository's allowance.
    const deadlineKey = `${continuation ? "continuation" : round}:${repository}`;
    const deadline =
      readDeadlines.get(deadlineKey) ??
      began + (continuation ? CONTINUATION_MS : CALL_MS);
    readDeadlines.set(deadlineKey, deadline);
    return Math.floor(deadline - began);
  }
  async function read(
    targets: readonly HubReadTarget[],
    notOlderThan: number,
    activeNotOlderThan?: number,
    part?: "merges",
    bound?: TickBound,
    continuation?: boolean,
  ): Promise<HubReadSlot[] | null> {
    const repository = targets[0]?.repository;
    if (
      repository === undefined ||
      targets.length > HUB_READ_TARGETS ||
      targets.some((one) => one.repository !== repository) ||
      !hello.capabilities.includes("read-v1")
    )
      return null;
    if (!hello.repositories.includes(repository))
      return targets.map(() => null);
    const began = performance.now();
    const timeoutMs = Math.min(
      roundTimeLeft(targets, repository, began, continuation),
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
        readRepository:
          part === undefined ? repository : `${repository}#${part}`,
      },
    );
    if (!answer.ok)
      return noteReadFailure(repository, targets, began, answer.failure, part);
    return recordSlots(
      readSlots(answer.value.body, targets.length, notOlderThan),
      part,
    );
  }

  // Allow the one probe after the retry time while keeping the original failure time.
  failure = undefined;
  try {
    const answer = await send("hello", {
      incarnation: hostIncarnation(root),
      ...hubVersion(),
      ...scope,
      capabilities: ["report-v1"],
    });
    const parsed = readHello(answer);
    if (parsed === null) {
      if (failure === undefined) stop("invalid-hello");
      return local;
    }
    hello = {
      ...parsed,
      repositories: parsed.repositories.filter((repo) =>
        scope.repositories.includes(repo),
      ),
    };
    if (hello.credential !== undefined && hello.expiresAt !== undefined) {
      const updated = rotateHubCredentials(
        credentials.value,
        hello.credential,
        hello.expiresAt,
      );
      if (!updated.ok) {
        stop("credentials-unwritable");
        return local;
      }
      credential = updated.value.credential;
    }
    try {
      rmSync(path, { force: true });
    } catch (error) {
      swallow(
        error,
        "the stale hub retry record permits a probe after its cooldown",
      );
    }
    firstFailure = undefined;
  } catch (error) {
    swallow(
      error,
      "the hub could not start a session, so dispatch stays local",
    );
    stop("hello-unavailable");
    return local;
  }

  return {
    status,
    observe,
    read,
    async report(receipt) {
      const measured = (counts: HubReportCounts) => {
        if (receipt !== undefined) receipt.hubReport = counts;
      };
      const reported = await reportHostTick(
        root,
        hello,
        async (page) => {
          const body = await send("report", page);
          if (body === REPORT_DEFERRED) {
            console.warn(
              "jig dispatch: the hub report is still busy and will be retried on a later tick",
            );
            return null;
          }
          if (isMapping(body) && validRevision(body.acknowledgement))
            return { acknowledgement: body.acknowledgement };
          if (failure === undefined) stop("invalid-acknowledgement");
          return null;
        },
        measured,
      );
      if (!reported.ok) {
        console.error(
          `jig dispatch: hub report failed: ${reported.failure.reason}`,
        );
        if (failure === undefined) stop(reported.failure.code);
      }
    },
  };
}
