// Scope: the enrolled hosts of a Team load run. Each joins with the program's
// own client and signs every request with its own key. They run in this
// process, since the run measures the Hub and not fifty dispatchers.
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  joinHub,
  type JoinNotice,
  waitsItOut,
} from "../../../packages/dispatcher/src/enrollment/join.ts";
import { hostLifecycle } from "../../../packages/dispatcher/src/enrollment/lifecycle.ts";
import { openEnrollmentState } from "../../../packages/dispatcher/src/enrollment/state.ts";
import { administrationSocket } from "../../../packages/hub/src/program/administration-channel.ts";
import {
  isHostBatchReply,
  type WorkResultRequest,
} from "../../../packages/protocol/src/contract/entry.ts";
import { HubRefusal } from "../../../packages/protocol/src/enrollment-failure.ts";
import {
  keyFingerprint,
  wirePublicKey,
} from "../../../packages/protocol/src/host-proof.ts";
import { signedBy } from "../hub-enrollment-fixture.ts";
import type { Program } from "../hub-program-install.ts";
import { HubFixtureError } from "../hub-server-data.ts";
import { frame } from "../hub-viewer-requests.ts";

/** Longer than the Hub's own limit for a request that it holds. */
export const ANSWER_WITHIN_MS = 60_000;
/** How long one host sign-up or greeting retries transient Hub refusals. */
export const JOIN_WITHIN_MS = 30_000;
export const JOIN_MAX_ATTEMPTS = 6;
const JOIN_RETRY_DELAY_MS = 250;

/** One administration command of the running Hub, over its own socket. */
export async function administer<Value>(
  { config }: Pick<Program, "config">,
  command: string,
  fields: object = {},
  signal?: AbortSignal,
): Promise<Value> {
  const timeout = AbortSignal.timeout(ANSWER_WITHIN_MS);
  const answer = await fetch("http://administration/", {
    unix: administrationSocket(config.databasePath),
    method: "POST",
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    body: JSON.stringify({
      command,
      instanceId: config.instanceId,
      actor: "operator",
      ...fields,
    }),
  });
  const reply = (await answer.json()) as { value?: Value };
  if (!answer.ok || reply.value === undefined)
    throw new HubFixtureError(`${command}: ${JSON.stringify(reply)}`);
  return reply.value;
}

const SLOTS = 4;

export interface Lease {
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly evidenceRevision: number;
}

const hubPin = ({ config }: Program, hubUrl: string) => ({
  hubUrl: new URL(hubUrl).origin,
  instanceId: config.instanceId,
  hubKeyFingerprint: keyFingerprint(
    wirePublicKey(createPublicKey(readFileSync(config.signingKeyFile, "utf8"))),
  ),
});

export interface RetryContext {
  readonly attempt: number;
  readonly remainingMs: () => number;
  readonly signal: AbortSignal;
}

export interface RetryJoinOptions {
  readonly what?: string;
  readonly withinMs?: number;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
  readonly signal?: AbortSignal | undefined;
  readonly sleep?: (ms: number) => Promise<unknown>;
  readonly now?: () => number;
  readonly onRetry?: (
    error: unknown,
    context: RetryContext,
  ) => Promise<void> | void;
}

function joinTimeout(
  name: string,
  what: string,
  withinMs: number,
  attempt: number,
  error?: unknown,
): HubFixtureError {
  const tries = attempt === 1 ? "1 attempt" : `${attempt} attempts`;
  const detail =
    error === undefined
      ? "deadline elapsed"
      : error instanceof Error
        ? error.message
        : String(error);
  return new HubFixtureError(
    `${name} did not finish ${what} within ${withinMs} ms (${tries}): ${detail}`,
    error === undefined ? undefined : { cause: error },
  );
}

/** Race one async step against an AbortSignal so a slow attempt or cleanup
 * cannot outrun the shared wall-clock deadline. */
function raceAbort<Value>(
  work: Promise<Value>,
  signal: AbortSignal,
): Promise<Value> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  return Promise.race([work, aborted]).finally(() => {
    signal.removeEventListener("abort", onAbort);
  });
}

const DEFAULT_RETRY_JOIN = {
  what: "sign-up",
  withinMs: JOIN_WITHIN_MS,
  maxAttempts: JOIN_MAX_ATTEMPTS,
  retryDelayMs: JOIN_RETRY_DELAY_MS,
  sleep: (ms: number): Promise<unknown> => Bun.sleep(ms),
  now: () => performance.now(),
};

function createRetryDeadline(
  name: string,
  what: string,
  withinMs: number,
  external: AbortSignal | undefined,
  state: { attempt: number; lastError: unknown },
) {
  const controller = new AbortController();
  const timeout = () =>
    joinTimeout(name, what, withinMs, state.attempt, state.lastError);
  const timer = setTimeout(
    () => controller.abort(timeout()),
    Math.max(0, withinMs),
  );
  const forward = () => controller.abort(external?.reason);
  external?.addEventListener("abort", forward, { once: true });
  if (external?.aborted) forward();
  return {
    signal: controller.signal,
    timeout,
    dispose() {
      clearTimeout(timer);
      external?.removeEventListener("abort", forward);
    },
  };
}

async function prepareNextAttempt(
  error: unknown,
  context: RetryContext,
  settings: typeof DEFAULT_RETRY_JOIN &
    Pick<RetryJoinOptions, "signal" | "onRetry">,
  deadline: ReturnType<typeof createRetryDeadline>,
  state: { attempt: number; lastError: unknown },
) {
  if (settings.signal?.aborted) throw settings.signal.reason;
  if (deadline.signal.aborted) throw deadline.timeout();
  if (!waitsItOut(error)) throw error;
  state.lastError = error;
  await raceAbort(
    Promise.resolve(settings.onRetry?.(error, context)),
    deadline.signal,
  );
  const leftMs = context.remainingMs();
  if (context.attempt >= settings.maxAttempts || leftMs <= 0)
    throw deadline.timeout();
  await raceAbort(
    Promise.resolve(settings.sleep(Math.min(settings.retryDelayMs, leftMs))),
    deadline.signal,
  );
}

/** Retry a host sign-up or greeting step on the transient refusals the
 * dispatcher itself waits out, enforcing one shared wall-clock deadline and
 * cancellation across every attempt and cleanup step. */
export async function retryJoin<Value>(
  name: string,
  run: (context: RetryContext) => Promise<Value>,
  options: RetryJoinOptions = {},
): Promise<Value> {
  const settings = { ...DEFAULT_RETRY_JOIN, ...options };
  const until = settings.now() + settings.withinMs;
  const remainingMs = () => Math.max(0, until - settings.now());
  const state = { attempt: 0, lastError: undefined as unknown };
  const deadline = createRetryDeadline(
    name,
    settings.what,
    settings.withinMs,
    settings.signal,
    state,
  );
  try {
    for (let attempt = 1; ; attempt += 1) {
      state.attempt = attempt;
      if (settings.signal?.aborted) throw settings.signal.reason;
      if (remainingMs() <= 0) throw deadline.timeout();
      const context: RetryContext = {
        attempt,
        remainingMs,
        signal: deadline.signal,
      };
      try {
        const value = await raceAbort(run(context), deadline.signal);
        if (remainingMs() <= 0) throw deadline.timeout();
        return value;
      } catch (error) {
        await prepareNextAttempt(error, context, settings, deadline, state);
      }
    }
  } finally {
    deadline.dispose();
  }
}

/** Bound `joinHub`'s approval poll on real wall time, even when the test clock
 * is held at a fixed past timestamp. */
export function boundedApprovalSleep(
  name: string,
  step: () => Promise<boolean>,
  withinMs = JOIN_WITHIN_MS,
  now: () => number = () => performance.now(),
  sleep: (ms: number) => Promise<unknown> = (ms) => Bun.sleep(ms),
  signal?: AbortSignal,
) {
  const until = now() + withinMs;
  return async () => {
    signal?.throwIfAborted();
    const leftMs = until - now();
    if (leftMs <= 0)
      throw new HubFixtureError(
        `${name} was not approved within ${withinMs} ms`,
      );
    if (await step()) return;
    signal?.throwIfAborted();
    const waitMs = Math.min(20, Math.max(0, until - now()));
    if (waitMs <= 0)
      throw new HubFixtureError(
        `${name} was not approved within ${withinMs} ms`,
      );
    await (signal
      ? raceAbort(Promise.resolve(sleep(waitMs)), signal)
      : sleep(waitMs));
  };
}

export interface JoinHostOptions {
  readonly onAttempt?: (attempt: number) => void;
  readonly onRateLimited?: () => void;
  readonly signal?: AbortSignal | undefined;
}

/** Join one host and approve it as its administrator does. */
export async function joinHost(
  program: Program,
  hubUrl: string,
  name: string,
  repositories: readonly string[],
  options: JoinHostOptions = {},
) {
  const { cwd, config, clock } = program;
  const state = openEnrollmentState(
    join(cwd, "hosts", name),
    config.instanceId,
  );
  let approvedHostId: string | undefined;
  await retryJoin(
    name,
    async (context) => {
      options.onAttempt?.(context.attempt);
      let notice: JoinNotice | undefined;
      approvedHostId = undefined;
      await joinHub(
        hubPin(program, hubUrl),
        {
          role: "dispatcher",
          hostKind: "shared",
          totalSlots: SLOTS,
          label: name,
          scope: { repositories: [...repositories], queues: ["default"] },
        },
        state,
        (shown) => {
          notice = shown;
        },
        {
          now: clock.now,
          sleep: boundedApprovalSleep(
            name,
            async () => {
              const shown = notice;
              notice = undefined;
              if (!shown) return false;
              const approved = await administer<{ hostId?: string }>(
                program,
                "approve",
                shown,
                context.signal,
              );
              approvedHostId = approved.hostId;
              return true;
            },
            context.remainingMs(),
            undefined,
            undefined,
            context.signal,
          ),
        },
      );
    },
    {
      what: "sign-up",
      signal: options.signal,
      async onRetry(error, context) {
        if (approvedHostId) {
          const target = approvedHostId;
          approvedHostId = undefined;
          // Withdraw a pending approval or revoke a late redemption (OP-ID-05)
          // so a fresh sign-up never leaves an orphaned active host behind.
          await administer(program, "revoke-host", { target }, context.signal);
        }
        if (error instanceof HubRefusal && error.code === "rate-limited")
          options.onRateLimited?.();
      },
    },
  );
  const host = hostOn(program, state);
  await retryJoin(name, () => host.greet(), {
    what: "greeting",
    signal: options.signal,
  });
  return host;
}

function hostOn(
  { clock, config }: Program,
  state: ReturnType<typeof openEnrollmentState>,
) {
  async function ask(
    hubUrl: string,
    path: string,
    kind: string,
    payload: object,
    { reconnects = false } = {},
  ) {
    const enrollment = state.current();
    const pin = { ...enrollment, hubUrl: new URL(hubUrl).origin };
    const message = { ...frame(kind, payload), id: crypto.randomUUID() };
    const send = (newConnection: boolean) => {
      const sign = signedBy(
        enrollment,
        pin,
        clock,
        path,
        message,
        {
          "x-jig-recovery-epoch": String(enrollment.recoveryEpoch),
          "x-jig-authority-generation": String(enrollment.authorityGeneration),
        },
        {
          keepalive: !reconnects && !newConnection,
          signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
        },
      );
      return sign();
    };
    return (await retryReset(send)) as {
      status: number;
      kind: string;
      payload: Record<string, unknown>;
    };
  }

  const [packageDigest = ""] = config.compatiblePackageDigests;
  const { status: greet } = hostLifecycle(state, packageDigest, {
    now: clock.now,
    sleep: (ms) => Bun.sleep(ms),
  });

  let samples = 0;

  return {
    ask,
    /** Tell the Hub that this host is there. */
    greet,
    /** Say which slots are free and ask for work, as a host does before the Hub
     * offers it any. */
    async offerSlots(hubUrl: string) {
      samples += 1;
      const { status, payload } = await ask(
        hubUrl,
        "/v1/status",
        "host.status",
        {
          hostSampleSeq: samples,
          sampledAtMs: clock.now(),
          totalSlots: SLOTS,
          availableSlots: SLOTS,
          activeAttempts: 0,
          degraded: false,
        },
      );
      if (status !== 200)
        throw new HubFixtureError(`host.status: ${JSON.stringify(payload)}`);
      await ask(hubUrl, "/v1/feed", "host.feed", { cursor: null, waitMs: 0 });
    },
    /** What the host's feed holds after a cursor, held for up to `waitMs`. */
    async feed(hubUrl: string, cursor: string | null, waitMs: number) {
      const { status, ...reply } = await ask(hubUrl, "/v1/feed", "host.feed", {
        cursor,
        waitMs,
      });
      if (status !== 200 || !isHostBatchReply(reply))
        throw new HubFixtureError(`host.feed: ${JSON.stringify(reply)}`);
      return reply.payload;
    },
    /** What the Hub says of this one lease, or why it refused the request. */
    async renew(hubUrl: string, { workId, attempt, leaseId }: Lease) {
      const { status, payload } = await ask(
        hubUrl,
        "/v1/lease/renew",
        "lease.renew",
        { leases: [{ workId, attempt, leaseId }] },
      );
      if (status !== 200) return String(payload.code);
      const results = Array.isArray(payload.results) ? payload.results : [];
      const mine = results.find((result) => result.leaseId === leaseId);
      return typeof mine?.status === "string" ? mine.status : "no result";
    },
    /** Report on a connection of its own, as after a lost one. */
    report: (hubUrl: string, payload: WorkResultRequest["payload"]) =>
      ask(hubUrl, "/v1/work/result", "work.result", payload, {
        reconnects: true,
      }),
  };
}

export type LoadHost = Awaited<ReturnType<typeof joinHost>>;

const RESET_CODES = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED"]);

function isConnectionReset(error: unknown): boolean {
  for (let cause: unknown = error, depth = 0; depth < 3; depth += 1) {
    if (typeof cause !== "object" || cause === null) return false;
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && RESET_CODES.has(code)) return true;
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

/** A reset connection is tried once more on a new connection, with a fresh
 * signature. Every host request can be sent again; the ones that write carry
 * an idempotency key, and renewal only extends the same leases. */
export async function retryReset<Value>(
  send: (newConnection: boolean) => Promise<Value>,
): Promise<Value> {
  try {
    return await send(false);
  } catch (error) {
    if (!isConnectionReset(error)) throw error;
    return await send(true);
  }
}

const OFFERED_WITHIN_MS = 45_000;

/** The host that an offer names and one that it doesn't ask for the work at the
 * same moment. Returns who holds each lease, with how many of the two claims
 * the Hub granted. */
export async function claimEach(
  hosts: readonly LoadHost[],
  hubUrl: string,
  workIds: readonly string[],
) {
  const read = async () =>
    (
      await Promise.all(
        hosts.map(async (host) => {
          const { events } = await host.feed(hubUrl, null, 0);
          return events.flatMap((event) =>
            event.kind === "work.offered" ? [{ host, ...event.payload }] : [],
          );
        }),
      )
    ).flat();
  // The Hub offers work on its own time. What it has not offered by the
  // deadline is held by nobody, which the run counts.
  const end = performance.now() + OFFERED_WITHIN_MS;
  let offers = await read();
  while (
    performance.now() < end &&
    workIds.some((id) => !offers.some(({ workId }) => workId === id))
  ) {
    await Bun.sleep(500);
    offers = await read();
  }
  return await Promise.all(
    workIds.map(async (workId) => {
      const offer = offers.find((each) => each.workId === workId);
      if (!offer) return { workId, granted: 0, holder: undefined };
      const claim = {
        offerId: offer.offerId,
        workId,
        expectedEvidenceRevision: offer.evidenceRevision,
        evaluationGeneration: offer.evaluationGeneration,
        grantRevision: offer.grantRevision,
      };
      const rival = hosts[(hosts.indexOf(offer.host) + 1) % hosts.length];
      const replies = await Promise.all(
        [rival, offer.host].map(async (host) => {
          const reply = await host?.ask(
            hubUrl,
            "/v1/work/claim",
            "work.claim",
            { ...claim, idempotencyKey: crypto.randomUUID() },
          );
          return host && reply?.status === 200
            ? { host, lease: reply.payload as unknown as Lease }
            : undefined;
        }),
      );
      const held = replies.filter((reply) => reply !== undefined);
      return { workId, granted: held.length, holder: held[0] };
    }),
  );
}

/** What an attempt used, under the name of its own run. */
export function usageReport(
  { workId, attempt, leaseId, evidenceRevision }: Lease,
  atMs: number,
): WorkResultRequest["payload"] {
  return {
    idempotencyKey: `usage-${leaseId}`,
    workId,
    attempt,
    leaseId,
    evidenceRevision,
    resultKind: "terminal",
    outcome: "failed",
    completedAtMs: atMs,
    usage: {
      inputTokens: 40,
      outputTokens: 9,
      tokenBreakdown: [
        {
          provider: "provider",
          model: "model",
          stage: "pickup.execute",
          inputTokens: 40,
          outputTokens: 9,
          startedAtMs: atMs - 2_000,
          endedAtMs: atMs - 1_000,
        },
      ],
    },
    runEvidence: {
      runId: `run:${leaseId}`,
      stage: "pickup.execute",
      coverage: "complete",
      billingClass: "unknown",
      includesChildren: true,
    },
  };
}
