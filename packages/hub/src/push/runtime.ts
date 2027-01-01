// Scope: shared wiring helper for opening the optional Web Push store,
// revocation/logout cleanup hooks, viewer handlers, and background delivery
// loop from both `program/run.ts` and the test fixture.
import { DEFAULT_PUSH_TERM_DAYS } from "@jig/protocol/web-push";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { HubClock } from "../core/clock.ts";
import type { GroupAccess } from "../core/viewer/group-access.ts";
import { laterQuestions } from "../identity/later-questions.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import type { SourceRefusals } from "../program/credential-refusals.ts";
import type { SourcesConfig } from "../program/sources-config.ts";
import { unreadable } from "../storage/alone.ts";
import { pushHandlers } from "../viewer/push-handlers.ts";
import {
  startPushDelivery,
  type PushDeliveryHandle,
  type PushDeliveryStorage,
} from "./delivery.ts";
import type { DnsLookup } from "./egress.ts";
import { PushStore, pushStorePath } from "./store.ts";
import { createPushTransport, type RawPushSender } from "./transport.ts";
import type { VapidKeyPair } from "./vapid.ts";

const DAY_MS = 24 * 3_600_000;

export interface PushCleanupHooks {
  readonly onViewerRevoked?: (principalId: string) => void;
  readonly onViewerGrantNarrowed?: (
    principalId: string,
    repos: readonly string[],
  ) => Promise<void> | void;
  readonly onSessionsEnded?: (
    principalId: string,
    sessionHash: string,
    all: boolean,
  ) => void;
}

export interface PushRuntimeConfig {
  readonly vapid: VapidKeyPair;
  /** 0 where the Hub trusts no front, so no device keeps notices through one. */
  readonly frontTermDays?: number;
  readonly lookup?: DnsLookup;
  readonly allowedHosts?: readonly string[];
  readonly sendRaw?: RawPushSender;
  readonly coalesceMs?: number;
  readonly deadlineMs?: number;
  readonly allowUnsafeLocalForTest?: boolean;
  readonly tlsCaForTest?: string | Buffer;
}

export function pushRuntimeConfig(
  vapid: VapidKeyPair | undefined,
  frontTermDays: number,
): PushRuntimeConfig | undefined {
  return vapid ? { vapid, frontTermDays } : undefined;
}

export function openOptionalPushStore(
  databasePath: string,
  instanceId: string,
  config: PushRuntimeConfig | undefined,
): PushStore | undefined {
  return config
    ? new PushStore(pushStorePath(databasePath), instanceId)
    : undefined;
}

export function pushCleanupHooks(
  store: PushStore | undefined,
  getDelivery?: () => PushDeliveryHandle | undefined,
): PushCleanupHooks {
  if (!store) return {};
  return {
    onViewerRevoked(principalId) {
      store.deleteViewer(principalId);
      getDelivery?.()?.cancelViewer(principalId);
    },
    async onViewerGrantNarrowed(principalId, repos) {
      // Before the worker runs nothing is sent, and its first pass decides.
      if (repos.length === 0)
        await getDelivery?.()?.endWithoutTopic(principalId);
    },
    onSessionsEnded(principalId, sessionHash, all) {
      store.deleteSessions(principalId, sessionHash, all);
      getDelivery?.()?.cancelViewer(principalId);
    },
  };
}

export function optionalPushHandlers(input: {
  readonly hub: Pick<
    PushDeliveryStorage,
    | "feedPosition"
    | "findTopicPerson"
    | "belongsToTopic"
    | "questionsToTell"
    | "reportsToTell"
    | "tasksToTell"
  > & {
    ready(): Promise<boolean>;
  };
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly now: () => number;
  readonly config: PushRuntimeConfig | undefined;
  readonly store: PushStore | undefined;
  readonly getDelivery?: () => PushDeliveryHandle | undefined;
}) {
  const { config, store } = input;
  return pushHandlers({
    hub: input.hub,
    viewers: input.viewers,
    now: input.now,
    ...(config && store
      ? {
          push: {
            vapidPublicKey: config.vapid.publicKey,
            frontTermDays: config.frontTermDays ?? DEFAULT_PUSH_TERM_DAYS,
            store,
            ...(config.lookup ? { lookup: config.lookup } : {}),
            ...(config.allowedHosts
              ? { allowedHosts: config.allowedHosts }
              : {}),
            onUnsubscribed(viewer, subscriptionId) {
              const delivery = input.getDelivery?.();
              if (!delivery) return;
              if (subscriptionId) delivery.cancelSubscription(subscriptionId);
              else delivery.cancelViewer(viewer);
            },
            ...(config.allowUnsafeLocalForTest
              ? { allowUnsafeLocalForTest: true }
              : {}),
          },
        }
      : {}),
  });
}

export function startOptionalPushDelivery(input: {
  /** Beside this file lies the one with the questions that people put aside. */
  readonly databasePath: string;
  readonly instanceId: string;
  readonly dashboardOrigin: string;
  readonly recoveryEpoch: number;
  readonly storage: PushDeliveryStorage;
  readonly repositories: readonly BoundRepository[];
  readonly sources?: SourcesConfig | undefined;
  /** The credentials a source refuses now. */
  readonly refusals?: SourceRefusals | undefined;
  readonly groups?: GroupAccess | undefined;
  readonly clock: HubClock;
  readonly config: PushRuntimeConfig | undefined;
  readonly defaultCoalesceMs?: number;
  readonly store: PushStore | undefined;
  readonly onDefect?: (phase: string) => void;
}): PushDeliveryHandle | undefined {
  const { config, store } = input;
  if (!config || !store) return undefined;
  const coalesceMs = config.coalesceMs ?? input.defaultCoalesceMs;
  const transport = createPushTransport({
    clock: input.clock,
    recoveryEpoch: input.recoveryEpoch,
    instanceId: input.instanceId,
    isReady: () => input.storage.ready(),
    ...(config.lookup ? { lookup: config.lookup } : {}),
    ...(config.allowedHosts ? { allowedHosts: config.allowedHosts } : {}),
    ...(config.sendRaw ? { sendRaw: config.sendRaw } : {}),
    ...(config.deadlineMs !== undefined
      ? { deadlineMs: config.deadlineMs }
      : {}),
    ...(config.allowUnsafeLocalForTest
      ? { allowUnsafeLocalForTest: true }
      : {}),
    ...(config.tlsCaForTest ? { tlsCaForTest: config.tlsCaForTest } : {}),
  });
  const later = laterQuestions(input.databasePath);
  return startPushDelivery({
    putAside(person, nowMs) {
      try {
        return later.list(person, nowMs);
      } catch (error) {
        // In a damaged file nothing is put aside any more, as in the Inbox. One
        // that cannot be read now is read again at the next pass.
        return unreadable(error) ? new Map() : undefined;
      }
    },
    instanceId: input.instanceId,
    dashboardOrigin: input.dashboardOrigin,
    vapid: config.vapid,
    storage: input.storage,
    store,
    transport,
    repositories: input.repositories,
    ...(input.sources ? { sources: input.sources } : {}),
    refusals: input.refusals,
    groups: input.groups,
    clock: input.clock,
    frontTermMs: (config.frontTermDays ?? DEFAULT_PUSH_TERM_DAYS) * DAY_MS,
    ...(coalesceMs !== undefined ? { coalesceMs } : {}),
    ...(input.onDefect ? { onDefect: input.onDefect } : {}),
  });
}
