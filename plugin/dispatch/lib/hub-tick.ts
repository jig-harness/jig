/** The optional hub session for one dispatcher tick. Local reads remain available throughout. */
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { stateRoot, type TickReceipt } from "../receipts.ts";
import type { MachineConfig } from "./machine-config.ts";

const CALL_MS = 2_000;
const TICK_MS = 10_000;
/** What of the tick's hub budget the world view's reads leave for the report. */
const REPORT_RESERVE_MS = 3_000;
const RETRY_MS = 60_000;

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
  /** What the hub serves beside reports: `read-v1` for the world view's reads. */
  capabilities?: string[];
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

export interface HubTick {
  status(): HubStatus | undefined;
  observe<T>(work: () => Promise<T>): Promise<T>;
  /**
   * The hub's copy of each of `targets` (at most `HUB_READ_TARGETS`),
   * confirmed by a read no earlier than `notOlderThan` (epoch
   * milliseconds); null for a target the hub holds no such copy of or
   * whose repository it does not serve. The whole answer is null when the
   * hub serves no reads, has failed this tick (its status says why), or
   * the tick's hub budget has no room left for a whole call beside the
   * report's share.
   */
  read(
    targets: readonly HubReadTarget[],
    notOlderThan: number,
  ): Promise<(HubHeld | null)[] | null>;
  report(): Promise<void>;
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

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The capabilities a `hello` answer lists, as a part of `Hello`; none when it lists no strings. */
function readCapabilities(value: unknown): Pick<Hello, "capabilities"> {
  return Array.isArray(value) &&
    value.every((name: unknown) => typeof name === "string")
    ? { capabilities: value as string[] }
    : {};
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
  const capabilities = readCapabilities(body.capabilities);
  if (credential === undefined && expiresAt === undefined)
    return { knownIncarnation, acknowledgement, repositories, ...capabilities };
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
    ...capabilities,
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
  let firstFailure = failure?.since;
  const status = (): HubStatus | undefined =>
    failure === undefined
      ? undefined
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

  async function send(call: string, body: unknown): Promise<unknown> {
    const timeoutMs = Math.min(CALL_MS, TICK_MS - spent);
    if (failure !== undefined || timeoutMs <= 0) return null;
    const began = performance.now();
    const answer = await callHub<unknown>(target, call, body, {
      credential,
      timeoutMs,
    });
    spent += Math.ceil(performance.now() - began);
    if (!answer.ok) {
      stop(answer.failure.protocolCode ?? answer.failure.code);
      return null;
    }
    return answer.value.body;
  }

  // What the reads in flight may still spend: a read is sent only when a
  // whole call fits beside them and the report's share.
  let reserved = 0;
  async function read(
    targets: readonly HubReadTarget[],
    notOlderThan: number,
  ): Promise<(HubHeld | null)[] | null> {
    if (
      targets.length === 0 ||
      targets.length > HUB_READ_TARGETS ||
      !(hello.capabilities ?? []).includes("read-v1") ||
      spent + reserved + CALL_MS > TICK_MS - REPORT_RESERVE_MS
    )
      return null;
    const served = targets.filter((one) =>
      hello.repositories.includes(one.repository),
    );
    if (served.length === 0) return targets.map(() => null);
    reserved += CALL_MS;
    const body = await send("read", { targets: served, notOlderThan });
    reserved -= CALL_MS;
    if (body === null) return null;
    const held =
      isMapping(body) && Array.isArray(body.targets) ? body.targets : null;
    if (held === null || held.length !== served.length) {
      if (failure === undefined) stop("invalid-read");
      return null;
    }
    const answers = new Map(
      served.map((one, at) => [one, heldTarget(held[at], notOlderThan)]),
    );
    return targets.map((one) => answers.get(one) ?? null);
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
    async report() {
      const reported = await reportHostTick(root, hello, async (page) => {
        if (spent >= TICK_MS) return null;
        const body = await send("report", page);
        if (isMapping(body) && validRevision(body.acknowledgement))
          return { acknowledgement: body.acknowledgement };
        if (failure === undefined) stop("invalid-acknowledgement");
        return null;
      });
      if (!reported.ok) {
        console.error(
          `jig dispatch: hub report failed: ${reported.failure.reason}`,
        );
        if (failure === undefined) stop(reported.failure.code);
      }
    },
  };
}
