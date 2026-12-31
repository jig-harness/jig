// Scope: viewer Web Push operations (`push.config`, `push.subscribe`,
// `push.unsubscribe`) mounted on `feed` and `auth`. All three require an active
// human browser viewer, exact Origin, and X-Jig-Csrf. When the Hub has no VAPID
// key, `push.config` reports `enabled: false` and `push.subscribe` refuses.
import { repositoriesWith } from "../core/viewer/access.ts";
import {
  MAX_PUSH_DEVICES_PER_VIEWER,
  type PushConfigRequest,
  type PushEventKind,
  type PushSubscribeRequest,
  type PushUnsubscribeRequest,
} from "@jig/protocol/web-push";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { validatePushKeys } from "../push/crypto.ts";
import { type DnsLookup, resolveAndPinPushEndpoint } from "../push/egress.ts";
import type { PushStore } from "../push/store.ts";
import {
  inTopics,
  newsBefore,
  type TopicNoticeReads,
  type TopicPeople,
} from "../push/topic-notices.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { checkAuthority } from "./recovery-authority.ts";

const DAY_MS = 24 * 3_600_000;

export interface PushHandlerOptions {
  readonly hub: Pick<RecoveredHubStorage, "ready" | "feedPosition"> &
    TopicPeople &
    TopicNoticeReads["storage"];
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly now: () => number;
  /** Present only when the Hub has a VAPID key beside its signing key. */
  readonly push?: {
    readonly vapidPublicKey: string;
    readonly frontTermDays: number;
    readonly store: PushStore;
    readonly lookup?: DnsLookup;
    readonly allowedHosts?: readonly string[];
    readonly onUnsubscribed?: (viewer: string, subscriptionId?: string) => void;
    readonly allowUnsafeLocalForTest?: boolean;
  };
}

function requireHumanBrowser(
  request: Parameters<HubHandler>[0],
  viewers: Pick<ViewerSessions, "verifyAccess">,
) {
  const session = sessionOf(request);
  const { access } = session;
  viewerValue(viewers.verifyAccess(access));
  if (access.audience !== "browser" || access.principalKind !== "human") {
    throw new RequestRefusal("outside-scope");
  }
  return access;
}

type Summary = {
  readonly subscriptionId: string;
  readonly eventKinds: readonly PushEventKind[];
};

/** What an older page can read of a device. It drops a subscription that the
 * Hub does not name, and reads none without a kind, so one with questions alone
 * shows as the nearest kind that the page knows. */
function forOlderPage({ subscriptionId, eventKinds }: Summary): Summary {
  const known = eventKinds.filter((kind) => kind !== "topic-questions");
  return {
    subscriptionId,
    eventKinds: known.length ? known : ["need-parked"],
  };
}

/** Which kinds a device has from now on. An older page can't say that it wants
 * questions too, so what was chosen before stays. */
function kindsToKeep(
  { questionNotices }: Parameters<HubHandler>[0],
  asked: readonly PushEventKind[],
  before: readonly PushEventKind[] = [],
): readonly PushEventKind[] {
  const isKept =
    !questionNotices &&
    before.includes("topic-questions") &&
    !asked.includes("topic-questions");
  return isKept ? [...asked, "topic-questions"] : asked;
}

/** A device is of use to whoever reads a repository or belongs to a topic. */
async function requireReach(
  hub: TopicPeople,
  access: ReturnType<typeof requireHumanBrowser>,
): Promise<void> {
  if (repositoriesWith(access, "work.read").length > 0) return;
  const person = await inTopics(hub, access.principalId);
  if (person === undefined) throw new RequestRefusal("recovery-paused", 2_000);
  if (person === null) throw new RequestRefusal("outside-scope");
}

export function pushHandlers({
  hub,
  viewers,
  now,
  push,
}: PushHandlerOptions): Readonly<
  Record<"push.config" | "push.subscribe" | "push.unsubscribe", HubHandler>
> {
  return {
    async "push.config"(request) {
      const access = requireHumanBrowser(request, viewers);
      const message = request.message as PushConfigRequest;
      await checkAuthority(hub, request.signal);
      if (!push) {
        return {
          status: 200,
          message: {
            kind: "push.config",
            v: 1,
            id: crypto.randomUUID(),
            replyTo: message.id,
            payload: {
              enabled: false,
              vapidPublicKey: null,
              maxDevices: MAX_PUSH_DEVICES_PER_VIEWER,
              activeCount: 0,
              subscription: null,
            },
          },
        };
      }
      const endpoint = message.payload.endpoint;
      const throughFront = access.sessionHash === undefined;
      const subscription = endpoint
        ? push.store.visitDevice({
            viewer: access.principalId,
            endpoint,
            throughFront,
            frontTermMs: push.frontTermDays * DAY_MS,
            nowMs: now(),
          })
        : null;
      return {
        status: 200,
        message: {
          kind: "push.config",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            enabled: true,
            vapidPublicKey: push.vapidPublicKey,
            maxDevices: MAX_PUSH_DEVICES_PER_VIEWER,
            activeCount: push.store.countForViewer(access.principalId),
            subscription:
              subscription && !request.questionNotices
                ? forOlderPage(subscription)
                : subscription,
            ...(throughFront ? { termDays: push.frontTermDays } : {}),
            ...(request.questionNotices ? { questionNotices: true } : {}),
          },
        },
      };
    },

    async "push.subscribe"(request) {
      const access = requireHumanBrowser(request, viewers);
      const message = request.message as PushSubscribeRequest;
      await checkAuthority(hub, request.signal);
      if (!push) {
        throw new RequestRefusal(
          "not-found",
          undefined,
          undefined,
          "Web Push notifications are not enabled on this Hub",
        );
      }
      await requireReach(hub, access);
      const { endpoint, keys, eventKinds: asked } = message.payload;
      if (!validatePushKeys(keys)) {
        throw new RequestRefusal(
          "invalid-request",
          undefined,
          undefined,
          "Invalid Web Push subscription keys",
        );
      }
      const checked = await resolveAndPinPushEndpoint(endpoint, {
        ...(push.lookup ? { lookup: push.lookup } : {}),
        ...(push.allowedHosts ? { allowedHosts: push.allowedHosts } : {}),
        signal: request.signal,
        ...(push.allowUnsafeLocalForTest
          ? { allowUnsafeLocalForTest: true }
          : {}),
      });
      if (!checked.ok) {
        throw new RequestRefusal(
          "invalid-request",
          undefined,
          undefined,
          "The push endpoint is not allowed",
        );
      }
      const person = await inTopics(hub, access.principalId);
      // Re-verify cancellation, recovery authority, and grant after async DNS lookup.
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      // Before the first durable boundary, a newly ready pull could still
      // become backlog when capture starts or retries. Admit subscriptions
      // once the seed is sealed or the delivery cursor is initialized.
      if (
        push.store.lastSerial() === undefined &&
        push.store.seed.boundary() === undefined
      ) {
        throw new RequestRefusal(
          "hub-busy",
          1_000,
          undefined,
          "The Hub is still preparing Web Push notifications",
        );
      }
      const before = push.store.findForViewerEndpoint(
        access.principalId,
        endpoint,
      )?.eventKinds;
      const eventKinds = kindsToKeep(request, asked, before);
      const hearsOfQuestions = eventKinds.includes("topic-questions");
      // What waits already would be told as new.
      if (
        person === undefined &&
        hearsOfQuestions &&
        !before?.includes("topic-questions")
      )
        throw new RequestRefusal("recovery-paused", 2_000);
      const nowMs = now();
      const stored = push.store.upsertSubscription({
        viewer: access.principalId,
        sessionHash: access.sessionHash ?? null,
        grantRevision: access.grantRevision,
        endpoint,
        p256dh: keys.p256dh,
        authSecret: keys.auth,
        eventKinds,
        nowMs,
        currentSerial: hub.feedPosition(nowMs).serial,
        topicsBefore: hearsOfQuestions ? newsBefore(hub, person, nowMs) : [],
      });
      if (!stored.ok) {
        throw new RequestRefusal(
          "budget-exhausted",
          undefined,
          undefined,
          `A viewer may keep at most ${MAX_PUSH_DEVICES_PER_VIEWER} subscribed devices`,
        );
      }
      return {
        status: 200,
        message: {
          kind: "push.subscribe",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: {
            subscriptionId: stored.subscriptionId,
            eventKinds: asked,
            activeCount: stored.activeCount,
            maxDevices: MAX_PUSH_DEVICES_PER_VIEWER,
          },
        },
      };
    },

    async "push.unsubscribe"(request) {
      const access = requireHumanBrowser(request, viewers);
      const message = request.message as PushUnsubscribeRequest;
      await checkAuthority(hub, request.signal);
      if (!push) {
        return {
          status: 200,
          message: {
            kind: "push.unsubscribe",
            v: 1,
            id: crypto.randomUUID(),
            replyTo: message.id,
            payload: { removed: false, activeCount: 0 },
          },
        };
      }
      const removed = push.store.deleteForViewer(access.principalId, {
        ...(message.payload.endpoint !== undefined
          ? { endpoint: message.payload.endpoint }
          : {}),
        ...(message.payload.subscriptionId !== undefined
          ? { subscriptionId: message.payload.subscriptionId }
          : {}),
      });
      if (removed.removed) {
        push.onUnsubscribed?.(
          access.principalId,
          message.payload.subscriptionId,
        );
      }
      return {
        status: 200,
        message: {
          kind: "push.unsubscribe",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: message.id,
          payload: removed,
        },
      };
    },
  };
}
