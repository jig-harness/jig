// Scope: a host's feed (OP-HOST-01): ready offers after the cursor and any
// passed offers it remembers, in a poll held until there is one.
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type HostAckRequest,
  type HostFeedRequest,
  isHostAckRequest,
  isHostFeedRequest,
} from "@jig/protocol/contract";
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import { derivedKey, type HubIdentityOptions } from "../identity/context.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import { checkpointNamed, type HostCheckpoint } from "../storage/host.ts";
import type { OfferedWork } from "../storage/index.ts";
import { parseStoredJson } from "../storage/records.ts";

/** How often a held poll looks again. */
const LOOK_MS = 500;
const MAX_EVENTS = 200;

/** What a cursor is bound to, and the last position served under it. */
interface Mark {
  readonly hostId: string;
  readonly boot?: string;
  readonly recoveryEpoch: number;
  readonly grantRevision: number;
  readonly after: number;
  readonly publicationAfter?: number;
  readonly deferred: readonly number[];
}

/** Cursors only this Hub instance can make. They are authenticated, not
 * secret, and give no access: the request's own proof does. */
function cursorCodec(key: Uint8Array) {
  const seal = (body: string) =>
    createHmac("sha256", key).update(body).digest();
  return {
    encode({
      hostId,
      boot,
      recoveryEpoch,
      grantRevision,
      after,
      publicationAfter,
      deferred,
    }: Mark): string {
      const [firstDeferred] = deferred;
      const body = JSON.stringify([
        hostId,
        recoveryEpoch,
        grantRevision,
        // An older Hub resumes before the first deferred offer.
        firstDeferred === undefined ? after : firstDeferred - 1,
        publicationAfter ?? 0,
        deferred.length ? [after, deferred] : null,
        boot,
      ]);
      return Buffer.concat([seal(body), Buffer.from(body)]).toString(
        "base64url",
      );
    },
    decode(cursor: string): Mark | undefined {
      const bytes = Buffer.from(cursor, "base64url");
      const body = bytes.subarray(32).toString("utf8");
      if (
        bytes.length <= 32 ||
        !timingSafeEqual(bytes.subarray(0, 32), seal(body))
      )
        return undefined;
      const [
        hostId,
        recoveryEpoch,
        grantRevision,
        safeAfter,
        publicationAfter = 0,
        scan,
        boot,
      ] = parseStoredJson(body) as [
        string,
        number,
        number,
        number,
        number?,
        ([number, number[]] | null)?,
        string?,
      ];
      const [after, deferred] = scan ?? [safeAfter, []];
      return {
        hostId,
        ...(boot === undefined ? {} : { boot }),
        recoveryEpoch,
        grantRevision,
        after,
        publicationAfter,
        deferred,
      };
    },
  };
}

const event = ({ ...payload }: OfferedWork) => ({
  kind: "work.offered",
  v: 1,
  id: `offer-${payload.offerId}`,
  payload,
});

/** Wait, but no longer than until the request or the Hub ends. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  const end = () => resolve();
  const timer = setTimeout(end, ms);
  signal.addEventListener("abort", end);
  await promise;
  signal.removeEventListener("abort", end);
  clearTimeout(timer);
}

export function hostFeed(options: HubIdentityOptions) {
  const { hub, now, random, dashboardApprovalHosts = [] } = options;
  const questionHosts = options.agentQuestions ? dashboardApprovalHosts : [];
  const cursors = cursorCodec(derivedKey(options, "host-cursor"));
  const { recoveryEpoch } = hub.fence;
  const stopping = new AbortController();

  function caller({ principal }: HubRequest) {
    if (principal.kind !== "host") throw new RequestRefusal("unauthorized");
    return principal;
  }

  /** The host as it is enrolled now. A held poll asks again at every look, so
   * a revocation or a newer process ends it. */
  function enrolled(request: HubRequest): StoredEnrollment {
    if (!hub.serving()) throw new RequestRefusal("recovery-paused");
    const { credentialId, incarnation } = caller(request);
    const found = hub.findCredential(credentialId);
    if (!found?.live) throw new RequestRefusal("credential-revoked");
    if (found.enrollment.role !== "dispatcher")
      throw new RequestRefusal("outside-scope");
    if (found.enrollment.boot !== incarnation)
      throw new RequestRefusal("incarnation-fenced");
    return found.enrollment;
  }

  /** Where to go on, or why the host starts again from the first open offer:
   * its earlier offers ended with the grant or the epoch they were made in. */
  function position(cursor: string | null, enrollment: StoredEnrollment) {
    if (cursor === null) return { after: 0 };
    const mark = cursors.decode(cursor);
    if (mark?.hostId !== enrollment.hostId)
      throw new RequestRefusal("invalid-cursor");
    if (mark.recoveryEpoch !== recoveryEpoch)
      return { after: 0, resetReason: "restore-resync" };
    if (mark.grantRevision !== enrollment.grantRevision)
      return { after: 0, resetReason: "grant-narrowed" };
    return {
      after: mark.after,
      publicationAfter: mark.publicationAfter ?? 0,
      deferred: mark.deferred,
    };
  }

  function look(request: HubRequest, message: HostFeedRequest) {
    const { cursor, maxEvents = MAX_EVENTS } = message.payload;
    const enrollment = enrolled(request);
    const { hostId, boot, grantRevision, grantExpiresAtMs } = enrollment;
    // Who asks is there, and may be chosen for the next offer.
    const takesOver = message.payload.takenOverPulls === true;
    const pickup = message.payload.questions === true;
    const followup = message.payload.followupQuestions === true;
    const precheck = message.payload.conflictPrecheck === true;
    hub.feedAsked(hostId, takesOver, pickup, grantRevision, followup, precheck);
    const {
      after,
      publicationAfter = 0,
      deferred = [],
      resetReason,
    } = position(cursor, enrollment);
    const decisions = message.payload.publicationEvents
      ? hub.publicationEvents(
          hostId,
          boot,
          options.instance.generation,
          publicationAfter,
          maxEvents,
          dashboardApprovalHosts,
        )
      : [];
    const remaining = maxEvents - decisions.length;
    const page =
      remaining === 0
        ? { ready: [], after, deferred }
        : hub.openOffers({
            hostId,
            boot,
            grantRevision,
            after,
            deferred,
            takesOver,
            conflictPrecheck: precheck,
            readsPickupLabel: message.payload.followupPickupLabel === true,
            ...(pickup || followup
              ? {
                  questions: { verifiedHosts: questionHosts, pickup, followup },
                }
              : {}),
            limit: remaining,
          });
    const hasEvents = page.ready.length + decisions.length > 0;
    return {
      due: hasEvents || resetReason !== undefined,
      // An offer must not leave under a grant that ended since this look.
      ...(hasEvents ? { grant: { hostId, boot, grantRevision } } : {}),
      payload: {
        cursor: cursors.encode({
          hostId,
          boot,
          recoveryEpoch,
          grantRevision,
          after: page.after,
          deferred: page.deferred,
          publicationAfter: decisions.at(-1)?.seq ?? publicationAfter,
        }),
        grantRevision,
        grantExpiresAtMs,
        serverTimeMs: now(),
        ...(resetReason === undefined ? {} : { reset: true, resetReason }),
        events: [
          ...decisions.map(({ event }) => event),
          ...page.ready.map(event),
        ],
      },
    };
  }

  function verifyCheckpoint(cursor: string): HostCheckpoint | undefined {
    const mark = cursors.decode(cursor);
    if (!mark?.boot) return undefined;
    const { hostId, boot, recoveryEpoch, grantRevision, after, deferred } =
      mark;
    const [firstDeferred] = deferred;
    return {
      hostId,
      boot,
      recoveryEpoch,
      grantRevision,
      streamSeq: firstDeferred === undefined ? after : firstDeferred - 1,
    };
  }

  async function acknowledge(request: HubRequest, message: HostAckRequest) {
    const { hostId, boot, grantRevision } = enrolled(request);
    const grant = { hostId, boot, grantRevision };
    const result = await hub.acknowledgeHostFeed(
      { ...grant, nowMs: now() },
      message,
      verifyCheckpoint,
    );
    if (!result.ok) {
      if (result.code === "invalid-cursor")
        throw new RequestRefusal(result.code);
      if (result.code === "grant-unavailable")
        throw new RequestRefusal("grant-stale");
      if (result.code === "busy") throw new RequestRefusal("hub-busy", 1_000);
      throw new RequestRefusal("recovery-paused", 2_000);
    }
    return grant;
  }

  const ack: HubHandler = async (request) => {
    const { message } = request;
    if (!isHostAckRequest(message)) throw new RequestRefusal("invalid-request");
    const grant = await acknowledge(request, message);
    return {
      status: 200,
      grant,
      message: {
        kind: "host.acked",
        v: 1,
        id: random(16).toString("hex"),
        replyTo: message.id,
        payload: {
          ackedStreamSeq: message.payload.streamSeq,
          serverTimeMs: now(),
        },
      },
    };
  };

  const handler: HubHandler = async (request) => {
    const { message } = request;
    if (!isHostFeedRequest(message))
      throw new RequestRefusal("invalid-request");
    const { ackedStreamSeq, cursor } = message.payload;
    if (ackedStreamSeq !== undefined) {
      if (cursor === null) throw new RequestRefusal("invalid-cursor");
      if (ackedStreamSeq === 0) {
        // Every stream starts there, so there is nothing to record, but the
        // cursor must still be this process's at that position.
        const { hostId, boot, grantRevision } = enrolled(request);
        const start = { hostId, boot, grantRevision, recoveryEpoch };
        if (
          !checkpointNamed(verifyCheckpoint(cursor), { ...start, streamSeq: 0 })
        )
          throw new RequestRefusal("invalid-cursor");
      } else
        await acknowledge(request, {
          kind: "host.ack",
          v: 1,
          id: message.id,
          payload: { streamSeq: ackedStreamSeq, cursor },
        });
    }
    const signal = AbortSignal.any([request.signal, stopping.signal]);
    const endsAt = performance.now() + message.payload.waitMs;
    for (;;) {
      const { due, payload, ...held } = measureLoopWork(() =>
        look(request, message),
      );
      const left = endsAt - performance.now();
      if (due || left <= 0 || signal.aborted)
        return {
          status: 200,
          ...held,
          message: {
            kind: "host.batch",
            v: 1,
            id: random(16).toString("hex"),
            replyTo: message.id,
            payload,
          },
        };
      await pause(Math.min(LOOK_MS, left), signal);
    }
  };

  return {
    handlers: { "host.feed": handler, "host.ack": ack },
    /** Answer every held poll now, so a stop does not wait for them. */
    stop: () => stopping.abort(),
  };
}
