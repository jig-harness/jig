// Scope: what the host's loop asks of the hub: the feed, a claim, a renewal
// and a release (OP-HOST-01, OP-HOST-04 to OP-HOST-06), and what a repair round
// answers (OP-HOST-08). Lease times come back
// on this machine's clock, so a hub whose clock differs changes nothing.
import {
  type GcCandidatesReply,
  type HostBatchReply,
  type HostStatusRequest,
  isHostBatchReply,
  isHostStatusReply,
  isHostStatusRequest,
  isGcCandidatesReply,
  isLeaseReleaseReply,
  isLeaseRenewReply,
  isOwnerLeaseAcquireReply,
  isWorkGrantedReply,
  isWorkDeclineReply,
  type WorkDeclineRequest,
  isWorldReadReply,
  type LeaseReleaseRequest,
  type LeaseRenewReply,
  type OwnerLeaseAcquireReply,
  type WorkClaimRequest,
  type WorkGrantedReply,
  type WorldReadReply,
} from "@jig/protocol/contract";
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import {
  createHubClient,
  type HostClock,
  type HubClient,
  randomId,
  type RequestLimits,
} from "@jig/protocol/hub-client";
import { waitsItOut } from "../enrollment/join.ts";
import { signer } from "../enrollment/lifecycle.ts";
import type { EnrollmentState } from "../enrollment/state.ts";
import { TOOL_RETRY_MS } from "./tool-holds.ts";

const FEED_WAIT_MS = 30_000;
/** The hub answers a held poll within this. */
const FEED_DEADLINE_MS = 40_000;
/** The deadline of an owner lease request (OP-HOST-05, OP-HOST-09). */
const OWNER_DEADLINE_MS = 2_000;

export const hubUnreachable = (error: unknown) =>
  error instanceof EnrollmentFailure && error.code === "hub-unreachable";

export type DeclineReason = WorkDeclineRequest["payload"]["reason"];
export type Claim = WorkClaimRequest["payload"];
export type Grant = WorkGrantedReply["payload"] & {
  /** When the lease ends on this machine's clock. */
  readonly endsAtMs: number;
};
type OwnerResult = NonNullable<
  LeaseRenewReply["payload"]["ownerResults"]
>[number];
export interface OwnerRenewal {
  readonly status: OwnerResult["status"];
  readonly endsAtMs: number;
}
export type ReleaseReason = Extract<
  LeaseReleaseRequest["payload"],
  { leaseId: string }
>["reason"];
export type Renewal = LeaseRenewReply["payload"]["results"][number] & {
  readonly endsAtMs: number;
};
export type OwnerLeaseGrant = OwnerLeaseAcquireReply["payload"] & {
  /** When the owner lease ends on this machine's clock. */
  readonly endsAtMs: number;
};

/** Whether asking again can bring an answer. A reply that did not verify may
 * come from something between the two. */
export const mayAnswerLater = (error: unknown): boolean =>
  waitsItOut(error) ||
  (error instanceof EnrollmentFailure && error.code === "unverified-reply") ||
  (error instanceof HubRefusal &&
    ["quarantine-active", "internal-defect", "stale-recovery-epoch"].includes(
      error.code,
    ));

/** How many consecutive signature-expired refusals a loop waits out before ending. */
const MAX_SIGNATURE_RETRIES = 3;

/** Bounded retry allowance for transient signature-expired refusals. */
export function signatureRetries() {
  let failures = 0;
  return {
    allows(error: unknown): boolean {
      if (
        !(error instanceof HubRefusal) ||
        error.code !== "signature-expired" ||
        failures >= MAX_SIGNATURE_RETRIES
      )
        return false;
      failures += 1;
      return true;
    },
    reset() {
      failures = 0;
    },
  };
}

const ENDED = [
  "incarnation-fenced",
  "credential-revoked",
  "credential-expired",
  "signature-invalid",
  "unauthorized",
];
/** The hub no longer takes this process for the host. */
export const isDisowned = (error: unknown): boolean =>
  error instanceof HubRefusal && ENDED.includes(error.code);

/** What else the Hub says of the host and not of its work. A signature is asked
 * for again first, so one that still expires means a wrong clock. */
const ABOUT_HOST = [
  "credential-suspended",
  "instance-mismatch",
  "signature-expired",
];

/** The Hub's answer about one piece of work, and not about this host. */
export const refusesWork = (error: unknown): error is HubRefusal =>
  error instanceof HubRefusal &&
  !isDisowned(error) &&
  !ABOUT_HOST.includes(error.code);

/** The forms of a status to try in turn, each with whether it reports room:
 * as sampled, then with the account windows and capacity older Hubs know. */
function statusForms(
  sample: HostStatusRequest["payload"],
  noMonthly: HostStatusRequest["payload"],
  withoutDuration: HostStatusRequest["payload"],
  plain: HostStatusRequest["payload"],
) {
  const total = ({
    stageSlots: _stageSlots,
    ...payload
  }: HostStatusRequest["payload"]) => payload;
  const byStage = sample.stageSlots !== undefined;
  const forms = [sample];
  if (noMonthly !== sample) forms.push(noMonthly);
  if (withoutDuration !== noMonthly) forms.push(withoutDuration);
  if (byStage) forms.push(total(withoutDuration));
  if (plain !== withoutDuration) forms.push(byStage ? total(plain) : plain);
  return forms.map((payload) => ({
    payload,
    capacity:
      payload.usableSlots !== undefined ||
      payload.limitedBy !== undefined ||
      payload.stageSlots !== undefined,
  }));
}

/** The sample as a Hub knows it that knows no monthly window. */
function withoutMonthly(
  sample: HostStatusRequest["payload"],
): HostStatusRequest["payload"] {
  const { accountBudgets } = sample;
  if (
    !accountBudgets?.some(({ windows }) =>
      windows.some(({ name }) => name === "monthly"),
    )
  )
    return sample;
  return {
    ...sample,
    accountBudgets: accountBudgets.map(({ windows, ...account }) => ({
      ...account,
      windows: windows.filter(({ name }) => name !== "monthly"),
    })),
  };
}

/** The sample as a Hub knows it that knows neither window durations nor
 * monthly windows. */
function withoutDurations(
  sample: HostStatusRequest["payload"],
): HostStatusRequest["payload"] {
  const noMonthly = withoutMonthly(sample);
  const { accountBudgets } = noMonthly;
  if (
    !accountBudgets?.some(({ windows }) =>
      windows.some(({ durationMs }) => durationMs !== undefined),
    )
  )
    return noMonthly;
  return {
    ...noMonthly,
    accountBudgets: accountBudgets.map(({ windows, ...account }) => ({
      ...account,
      windows: windows.map(({ durationMs: _duration, ...window }) => window),
    })),
  };
}

/** The sample as a Hub knows it that cannot say why a reading is missing. */
function withoutReasons(
  sample: HostStatusRequest["payload"],
): HostStatusRequest["payload"] {
  const { accountBudgets } = sample;
  if (
    !accountBudgets?.some(
      ({ noReading, models, windows }) =>
        noReading || models || windows.some(({ group }) => group),
    )
  )
    return sample;
  return {
    ...sample,
    accountBudgets: accountBudgets.map(
      ({ noReading: _noReading, models: _models, windows, ...account }) => ({
        ...account,
        windows: windows.filter(({ group }) => group === undefined),
      }),
    ),
  };
}

/** The sample with provider routes only for the repositories in scope, checked
 * against the contract before it is sent. */
function checkedSample(
  sample: HostStatusRequest["payload"],
  repositories: () => readonly string[],
): HostStatusRequest["payload"] {
  const routes = sample.runnerProviderRoutes;
  const scoped = routes
    ? {
        ...sample,
        runnerProviderRoutes: routes.filter(({ repo }) =>
          repositories().includes(repo),
        ),
      }
    : sample;
  if (
    !isHostStatusRequest({
      kind: "host.status",
      v: 1,
      id: "local-sample",
      payload: scoped,
    })
  )
    throw new EnrollmentFailure(
      "invalid-arguments",
      "The host status report is invalid",
    );
  return scoped;
}

/** When a hub that refused what an older one does not know is asked again. */
const ASK_AGAIN_MS = 600_000;

/** What a host may say in the feed that an older Hub refuses, the newest
 * first: that it carries the questions of its follow-ups, that it reads the
 * pickup label of a follow-up, that it carries the questions of its pickups,
 * and that it carries on pull requests which were handed over. */
const FEED_WORDS = [
  "conflictPrecheck",
  "followupQuestions",
  "followupPickupLabel",
  "questions",
  "takenOverPulls",
] as const;
type FeedWord = (typeof FEED_WORDS)[number];
export type QuestionWord = Extract<FeedWord, "questions" | "followupQuestions">;

export interface HostHubOptions {
  readonly connectivity?: (reachable: boolean) => void;
  /** Re-greet the Hub as this process's own incarnation after a restore moves
   * the recovery epoch, so `state` learns the new authority generation. */
  readonly greet?: (incarnation: string) => Promise<void>;
}

export function trackHubConnectivity(changed: HostHubOptions["connectivity"]) {
  let reachable = true;
  let requests = 0;
  let answeredThrough = 0;

  function observe(connected: boolean) {
    if (connected === reachable) return;
    reachable = connected;
    changed?.(reachable);
  }

  return () => {
    const request = ++requests;
    return {
      answered() {
        answeredThrough = requests;
        observe(true);
      },
      failed() {
        // A timeout from a request already in flight at the last verified
        // reply does not show that contact was lost again.
        if (request > answeredThrough) observe(false);
      },
    };
  };
}

export function hostHub(
  state: EnrollmentState,
  clock: HostClock,
  options?: HostHubOptions,
) {
  const opened = state.current();
  const raw = createHubClient(opened, clock, opened.recoveryEpoch);
  const connectivity = trackHubConnectivity(options?.connectivity);
  const send: HubClient["signed"] = async (
    path,
    message,
    signer,
    reply,
    limits,
  ) => {
    const request = connectivity();
    try {
      const answer = await raw.signed(path, message, signer, reply, limits);
      request.answered();
      return answer;
    } catch (error) {
      if (error instanceof HubRefusal) request.answered();
      if (hubUnreachable(error) && !limits?.signal?.aborted) request.failed();
      throw error;
    }
  };

  let { incarnation } = opened;
  let publicationEvents = false;
  /** What this host tells the Hub in the feed. */
  const says = new Set<FeedWord>([
    "conflictPrecheck",
    "followupPickupLabel",
    "takenOverPulls",
  ]);
  /** What the Hub refused to hear. It is asked again once it was away, and now
   * and then, since it may have been replaced between two requests. */
  const unheard = new Set<string>();
  let asksAgainAtMs = 0;
  let capacityReports = false;
  let greeting: Promise<void> | undefined;

  // The key is read each time, because a rotation replaces it. The process is
  // not: one that the hub fenced must not go on under its successor's name.
  const self = () => signer(state.current(), incarnation);

  const needsGreet = () =>
    Boolean(options?.greet) && raw.epoch() > state.current().recoveryEpoch;

  async function syncEpoch(): Promise<void> {
    if (!needsGreet()) return;
    greeting ??= Promise.resolve()
      .then(() => options?.greet?.(incarnation))
      .finally(() => {
        greeting = undefined;
      });
    await greeting;
  }

  /** When a lease ends here that had `leftMs` when the hub answered. The clock
   * may be set back between two signatures of one request, so the earlier of
   * both readings counts. */
  const endOf = (askedAtMs: number, leftMs: number) =>
    Math.min(askedAtMs, clock.now()) + leftMs;

  const client: HubClient = {
    ...raw,
    async signed(path, message, signerValue, isReply, limits) {
      const ownSigner = signerValue.incarnation === incarnation;
      await syncEpoch();
      const activeSigner = ownSigner ? self() : signerValue;
      try {
        const reply = await send(path, message, activeSigner, isReply, limits);
        await syncEpoch();
        return reply;
      } catch (error) {
        if (needsGreet()) await syncEpoch();
        if (
          ownSigner &&
          error instanceof HubRefusal &&
          error.code === "grant-stale" &&
          state.current().authorityGeneration > activeSigner.authorityGeneration
        )
          return await send(
            path,
            { ...message, id: randomId() },
            self(),
            isReply,
            limits,
          );
        throw error;
      }
    },
  };

  function ask<Reply>(
    path: string,
    kind: string,
    payload: object,
    isReply: (value: unknown) => value is Reply,
    limits?: RequestLimits,
  ): Promise<Reply> {
    const message = { kind, v: 1, id: randomId(), payload };
    return client.signed(path, message, self(), isReply, limits);
  }

  /** Say no more of what an older Hub refused. Any other failure is thrown. */
  function leaveOut(word: string | undefined, error: unknown) {
    asksAgainAtMs = clock.now() + ASK_AGAIN_MS;
    const isOlder =
      error instanceof HubRefusal && error.code === "invalid-request";
    if (!isOlder || word === undefined) {
      unheard.clear();
      throw error;
    }
    unheard.add(word);
  }

  return {
    client,
    self,
    hostId: () => state.current().hostId,
    grantRevision: () => state.current().grantRevision,
    enablePublicationEvents() {
      publicationEvents = true;
    },

    /** The installed harness lets these agents ask, so the Hub is told that
     * this host carries their questions. It decides whether they may. */
    enableQuestions(word: QuestionWord) {
      says.add(word);
    },

    /** Another harness is installed, which has to say it anew. */
    forgetQuestions() {
      says.delete("questions");
      says.delete("followupQuestions");
    },

    /** Speak for the process that just became the host's one. */
    speakAs(current: string) {
      incarnation = current;
      capacityReports = false;
    },

    async feed(
      cursor: string | null,
      signal: AbortSignal,
    ): Promise<HostBatchReply["payload"]> {
      if (clock.now() >= asksAgainAtMs) unheard.clear();
      // Each refusal leaves out one more, until the Hub knows all that is left.
      for (;;) {
        const told = FEED_WORDS.filter(
          (word) => says.has(word) && !unheard.has(word),
        );
        try {
          const batch = await ask(
            "/v1/feed",
            "host.feed",
            {
              cursor,
              waitMs: FEED_WAIT_MS,
              ...(publicationEvents ? { publicationEvents: true } : {}),
              ...Object.fromEntries(told.map((word) => [word, true])),
            },
            isHostBatchReply,
            { deadlineMs: FEED_DEADLINE_MS, signal },
          );
          return batch.payload;
        } catch (error) {
          leaveOut(told[0], error);
        }
      }
    },

    async status(
      sample: HostStatusRequest["payload"],
      onLegacy?: () => void,
    ): Promise<void> {
      sample = checkedSample(sample, () => state.current().scope.repositories);
      const { runnerToolHolds, ...withPostgres } = sample;
      const { testPostgresMajors, ...withSettings } = withPostgres;
      const { runnerSettingsRevision, ...withRoutes } = withSettings;
      const { runnerProviderRoutes, ...known } = withRoutes;
      const noMonthly = withoutMonthly(known);
      const withoutDuration = withoutDurations(noMonthly);
      const plain = withoutReasons(withoutDuration);
      const { usableSlots, limitedBy, stageSlots, ...prior } = plain;
      const { accountBudgets, quotaWaits, quotaBlockedUntilMs, ...legacy } =
        prior;
      const hadCapacity =
        usableSlots !== undefined ||
        limitedBy !== undefined ||
        stageSlots !== undefined;
      const hadBudgets =
        accountBudgets !== undefined ||
        quotaWaits !== undefined ||
        quotaBlockedUntilMs !== undefined;

      async function send(
        payload: HostStatusRequest["payload"],
        mayFallBack: boolean,
      ) {
        try {
          await ask("/v1/status", "host.status", payload, isHostStatusReply);
          return true;
        } catch (error) {
          if (
            mayFallBack &&
            error instanceof HubRefusal &&
            error.code === "invalid-request"
          )
            return false;
          throw error;
        }
      }

      async function sendExtended(payload: HostStatusRequest["payload"]) {
        if (await send(payload, true)) return true;
        const noMonthlyForm = withoutMonthly(payload);
        if (noMonthlyForm !== payload && (await send(noMonthlyForm, true)))
          return true;
        const compatible = withoutDurations(noMonthlyForm);
        return compatible !== noMonthlyForm && (await send(compatible, true));
      }

      const extended = [
        { feature: runnerToolHolds, payload: sample },
        { feature: testPostgresMajors, payload: withPostgres },
        { feature: runnerSettingsRevision, payload: withSettings },
        { feature: runnerProviderRoutes, payload: withRoutes },
      ];
      for (const { feature, payload } of extended)
        if (feature !== undefined && (await sendExtended(payload))) {
          capacityReports = hadCapacity;
          return;
        }
      for (const form of statusForms(known, noMonthly, withoutDuration, plain))
        if (await send(form.payload, hadCapacity || hadBudgets)) {
          capacityReports = form.capacity;
          return;
        }
      capacityReports = false;
      if (!hadCapacity || !(await send(prior, hadBudgets)))
        await send(legacy, false);
      onLegacy?.();
    },

    acceptsExecutionPlace: () => capacityReports,

    async decline(
      {
        offerId,
        workId,
      }: Pick<WorkDeclineRequest["payload"], "offerId" | "workId">,
      reason: DeclineReason,
      signal: AbortSignal,
      toolRetryAtMs?: number,
    ): Promise<boolean> {
      const toolRetryInMs =
        toolRetryAtMs === undefined
          ? undefined
          : Math.min(
              TOOL_RETRY_MS,
              Math.max(0, Math.ceil(toolRetryAtMs - clock.now())),
            );
      try {
        const { payload } = await ask(
          "/v1/work/decline",
          "work.decline",
          {
            offerId,
            workId,
            reason,
            idempotencyKey: `decline:${offerId}`,
            ...(toolRetryInMs === undefined ? {} : { toolRetryInMs }),
          },
          isWorkDeclineReply,
          { deadlineMs: 2_000, signal },
        );
        if (payload.offerId !== offerId)
          throw new EnrollmentFailure(
            "unverified-reply",
            "The Hub declined another offer",
          );
        return true;
      } catch (error) {
        // Releases before this route leave the offer with its original expiry.
        if (error instanceof HubRefusal && error.code === "not-found")
          return false;
        throw error;
      }
    },

    /** Take the single writer's owner lease of a repository this host serves.
     * Asked again with the same key, the Hub names the lease it gave. */
    async acquireOwnerLease(
      repo: string,
      idempotencyKey: string,
      signal: AbortSignal,
    ): Promise<OwnerLeaseGrant> {
      const askedAtMs = clock.now();
      const { payload } = await ask(
        "/v1/owner/acquire",
        "owner.lease.acquire",
        { idempotencyKey, repo, grantRevision: state.current().grantRevision },
        isOwnerLeaseAcquireReply,
        { deadlineMs: OWNER_DEADLINE_MS, signal },
      );
      if (payload.repo !== repo)
        throw new EnrollmentFailure(
          "unverified-reply",
          "The Hub granted the owner lease of another repository",
        );
      const leftMs = payload.leaseExpiresAtMs - payload.serverTimeMs;
      return { ...payload, endsAtMs: endOf(askedAtMs, leftMs) };
    },

    /** Extend an owner lease, or learn why it ended. */
    async renewOwnerLease(
      { ownerLeaseId, repo, ownerGeneration }: OwnerLeaseGrant,
      signal: AbortSignal,
    ): Promise<OwnerRenewal> {
      const askedAtMs = clock.now();
      const { payload } = await ask(
        "/v1/lease/renew",
        "lease.renew",
        { leases: [], ownerLeases: [{ ownerLeaseId, repo, ownerGeneration }] },
        isLeaseRenewReply,
        { deadlineMs: OWNER_DEADLINE_MS, signal },
      );
      const result = payload.ownerResults?.find(
        (each) => each.ownerLeaseId === ownerLeaseId,
      );
      if (!result)
        throw new EnrollmentFailure(
          "unverified-reply",
          "The hub renewed another owner lease",
        );
      const { status, leaseExpiresAtMs = payload.serverTimeMs } = result;
      return {
        status,
        endsAtMs: endOf(askedAtMs, leaseExpiresAtMs - payload.serverTimeMs),
      };
    },

    async claim(claim: Claim): Promise<Grant> {
      const askedAtMs = clock.now();
      const { payload } = await ask(
        "/v1/work/claim",
        "work.claim",
        claim,
        isWorkGrantedReply,
      );
      const leftMs = payload.leaseExpiresAtMs - payload.serverTimeMs;
      return { ...payload, endsAtMs: endOf(askedAtMs, leftMs) };
    },

    /** The snapshot of a repair round, or review evidence for a follow-up. */
    async world(
      workId: string,
      threadsOnly = false,
      limits?: RequestLimits,
    ): Promise<WorldReadReply["payload"]> {
      const read = async (include: readonly string[], more: object = {}) =>
        (
          await ask(
            "/v1/read",
            "world.read",
            { workId, include, ...more },
            isWorldReadReply,
            limits,
          )
        ).payload;
      if (!threadsOnly) return await read(["pr", "threads", "ci"]);
      try {
        return await read(["threads"], { authorTrust: true });
      } catch (error) {
        // An older Hub refuses the field, and does not know the levels.
        if (error instanceof HubRefusal && error.code === "invalid-request")
          return await read(["threads"]);
        throw error;
      }
    },

    async gcCandidates(
      repo: string,
      sinceAtMs: number,
      signal: AbortSignal,
    ): Promise<GcCandidatesReply["payload"]> {
      const { payload } = await ask(
        "/v1/gc/candidates",
        "gc.candidates",
        { repo, sinceAtMs, maxItems: 200 },
        isGcCandidatesReply,
        { deadlineMs: 2_000, signal },
      );
      if (payload.repo !== repo)
        throw new EnrollmentFailure(
          "unverified-reply",
          "The Hub returned cleanup candidates of another repository",
        );
      return payload;
    },

    async renew(grant: Grant): Promise<Renewal> {
      const { leaseId, workId, attempt } = grant;
      const askedAtMs = clock.now();
      const { payload } = await ask(
        "/v1/lease/renew",
        "lease.renew",
        { leases: [{ leaseId, workId, attempt }] },
        isLeaseRenewReply,
      );
      const result = payload.results.find((each) => each.leaseId === leaseId);
      if (!result)
        throw new EnrollmentFailure(
          "unverified-reply",
          "The hub renewed another lease",
        );
      const { leaseExpiresAtMs = payload.serverTimeMs } = result;
      return {
        ...result,
        endsAtMs: endOf(askedAtMs, leaseExpiresAtMs - payload.serverTimeMs),
      };
    },

    /** Give a lease back. A Hub that does not know `retryAtMs` refuses the whole
     * message, and is told the rest. */
    async release(
      grant: Grant,
      reason: ReleaseReason,
      retryAtMs?: number,
      signal?: AbortSignal,
    ): Promise<number> {
      const { leaseId, workId, attempt } = grant;
      const send = (named: { readonly retryAtMs?: number }) =>
        ask(
          "/v1/lease/release",
          "lease.release",
          {
            // The reason is part of what the key stands for.
            idempotencyKey: `release:${leaseId}:${reason}`,
            leaseId,
            workId,
            attempt,
            reason,
            ...named,
          },
          isLeaseReleaseReply,
          signal ? { deadlineMs: 2_000, signal } : undefined,
        );
      const { payload } = await (retryAtMs === undefined
        ? send({})
        : send({ retryAtMs }).catch((error: unknown) => {
            if (error instanceof HubRefusal && error.code === "invalid-request")
              return send({});
            throw error;
          }));
      if (!("leaseId" in payload) || payload.leaseId !== leaseId)
        throw new EnrollmentFailure(
          "unverified-reply",
          "The Hub released another lease",
        );
      return payload.releasedAtMs;
    },
  };
}

export type HostHub = ReturnType<typeof hostHub>;
