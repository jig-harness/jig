// Scope: the enrolled hosts of a Team load run. Each joins with the program's
// own client and signs every request with its own key. They run in this
// process, since the run measures the Hub and not fifty dispatchers.
import { AsyncLocalStorage } from "node:async_hooks";
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hostLifecycle } from "../../../packages/dispatcher/src/enrollment/lifecycle.ts";
import {
  joinHub,
  type JoinNotice,
} from "../../../packages/dispatcher/src/enrollment/join.ts";
import { openEnrollmentState } from "../../../packages/dispatcher/src/enrollment/state.ts";
import { administrationSocket } from "../../../packages/hub/src/program/administration-channel.ts";
import {
  isHostBatchReply,
  type WorkResultRequest,
} from "../../../packages/protocol/src/contract/entry.ts";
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
export class WalkTimeout extends HubFixtureError {}
type G = { s: AbortSignal; close(e?: unknown): void; q: Set<Promise<unknown>> };
const gates = new AsyncLocalStorage<G>();
const sig = (a?: AbortSignal, b?: AbortSignal) =>
  a && b && a !== b ? AbortSignal.any([a, b]) : (a ?? b);
function send<T>(
  fn: (s: AbortSignal) => Promise<T>,
  ms = ANSWER_WITHIN_MS,
  extra?: AbortSignal,
) {
  const g = gates.getStore();
  const a = sig(g?.s, extra);
  if (a?.aborted) return Promise.reject(a.reason);
  const p = fn(sig(AbortSignal.timeout(ms), a) as AbortSignal);
  if (!g) return p;
  const d: Promise<unknown> = p.finally(() => g.q.delete(d)).catch(() => 0);
  g.q.add(d);
  return p;
}
function nap(ms: number, extra?: AbortSignal) {
  const a = sig(gates.getStore()?.s, extra);
  if (a?.aborted) return Promise.reject(a.reason);
  if (ms <= 0) return Promise.resolve();
  const rej = () => Promise.reject(a?.reason);
  return delay(ms, undefined, { signal: a }).catch(rej);
}
async function all<const T extends readonly Promise<unknown>[]>(
  ps: T,
  over?: AbortSignal,
) {
  let first: [unknown] | undefined;
  const on = (e: unknown) => {
    if (!over?.aborted && !first) {
      first = [e];
      gates.getStore()?.close(e);
    }
    throw e;
  };
  const r = await Promise.allSettled(ps.map((p) => p.catch(on)));
  if (first) throw first[0];
  const v = r.map((x) => (x as PromiseFulfilledResult<unknown>).value);
  return (over ? [] : v) as { [K in keyof T]: Awaited<T[K]> };
}
async function run(
  ext: AbortSignal | undefined,
  ms: number,
  fn: (s: AbortSignal) => Promise<void>,
) {
  if (ext?.aborted) throw ext.reason;
  const [ac, q] = [new AbortController(), new Set<Promise<unknown>>()];
  const s = ac.signal;
  let first: [unknown] | undefined;
  const close = (e?: unknown) => {
    if (e !== undefined) first ??= [e];
    if (!s.aborted) ac.abort(e ?? new HubFixtureError("closed"));
  };
  const onExt = { once: true, signal: s };
  ext?.addEventListener("abort", () => close(ext.reason), onExt);
  let t: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<"cap">((r) => {
    s.onabort = () => {
      t = setTimeout(() => r("cap"), ms);
    };
  });
  const drain = async () => {
    close();
    while (q.size) await Promise.allSettled([...q]);
  };
  const p = gates.run({ s, close, q }, () => fn(s));
  const out = await Promise.race([p.catch(close).finally(drain), cap]);
  clearTimeout(t);
  const c = first ? first[0] : s.reason;
  const m = c instanceof Error ? c.message : String(c);
  if (out === "cap")
    throw new WalkTimeout(`${m}; walk did not end within ${ms} ms; port kept`);
  if (first) throw first[0];
}
export const gate = { all, nap, run, send };

/** One administration command of the running Hub, over its own socket. */
export function administer<Value>(
  { config }: Pick<Program, "config">,
  command: string,
  fields: object = {},
): Promise<Value> {
  return send(async (signal) => {
    const answer = await fetch("http://administration/", {
      unix: administrationSocket(config.databasePath),
      method: "POST",
      signal,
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
  });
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

/** Join one host and approve it as its administrator does. */
export async function joinHost(
  program: Program,
  hubUrl: string,
  name: string,
  repositories: readonly string[],
) {
  const { cwd, config, clock } = program;
  const state = openEnrollmentState(
    join(cwd, "hosts", name),
    config.instanceId,
  );
  let notice: JoinNotice | undefined;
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
      async sleep() {
        const shown = notice;
        notice = undefined;
        if (shown) await administer(program, "approve", shown);
        else await nap(20);
      },
    },
  );
  const host = hostOn(program, state);
  await host.greet();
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
    const hdr = {
      "x-jig-recovery-epoch": String(enrollment.recoveryEpoch),
      "x-jig-authority-generation": String(enrollment.authorityGeneration),
    };
    const askOnce = (fresh: boolean) =>
      send((signal) =>
        signedBy(enrollment, pin, clock, path, message, hdr, {
          keepalive: !reconnects && !fresh,
          signal,
        })(),
      );
    return (await retryReset(askOnce)) as {
      status: number;
      kind: string;
      payload: Record<string, unknown>;
    };
  }

  const [packageDigest = ""] = config.compatiblePackageDigests;
  const { status: greet } = hostLifecycle(state, packageDigest, {
    now: clock.now,
    sleep: (ms) => nap(ms),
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
    if (gates.getStore()?.s.aborted || !isConnectionReset(error)) throw error;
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
      await all(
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
    !gates.getStore()?.s.aborted &&
    performance.now() < end &&
    workIds.some((id) => !offers.some(({ workId }) => workId === id))
  ) {
    await nap(500);
    offers = await read();
  }
  return await all(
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
      const replies = await all(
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
