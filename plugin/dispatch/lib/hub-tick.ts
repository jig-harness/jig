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
  capabilities: string[];
  credential?: string;
  expiresAt?: number;
}

export interface HubTick {
  status(): HubStatus | undefined;
  observe<T>(work: () => Promise<T>): Promise<T>;
  report(): Promise<void>;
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
