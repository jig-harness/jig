// Scope: viewer Web Push operations (`push.config`, `push.subscribe`,
// `push.unsubscribe`) mounted on `feed` and `auth`. All three require an active
// human browser viewer, exact Origin, and X-Jig-Csrf. When the Hub has no VAPID
// key, `push.config` reports `enabled: false` and `push.subscribe` refuses.
import { repositoriesWith } from "../core/viewer/access.ts";
import {
  MAX_PUSH_DEVICES_PER_VIEWER,
  type PushConfigRequest,
  type PushSubscribeRequest,
  type PushUnsubscribeRequest,
} from "@jig/protocol/web-push";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { validatePushKeys } from "../push/crypto.ts";
import { type DnsLookup, resolveAndPinPushEndpoint } from "../push/egress.ts";
import type { PushStore } from "../push/store.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { checkAuthority } from "./recovery-authority.ts";

const DAY_MS = 24 * 3_600_000;

export interface PushHandlerOptions {
  readonly hub: Pick<RecoveredHubStorage, "ready" | "feedPosition">;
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
            subscription,
            ...(throughFront ? { termDays: push.frontTermDays } : {}),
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
      if (repositoriesWith(access, "work.read").length === 0) {
        throw new RequestRefusal("outside-scope");
      }
      const { endpoint, keys, eventKinds } = message.payload;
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
            eventKinds: stored.eventKinds,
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
