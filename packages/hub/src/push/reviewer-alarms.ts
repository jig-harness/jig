import type { Database } from "bun:sqlite";
import { GITHUB_FORGE } from "../program/sources-config.ts";
import { holdsOn } from "../core/viewer/access.ts";
import type { LiveViewerGrant } from "../core/viewer/ports.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { PushCandidateEvent } from "./events.ts";
import type {
  PushStore,
  StoredPendingPush,
  StoredPushSubscription,
} from "./store.ts";
import { topicBatches } from "./topic-notices.ts";

interface ReviewerAlarmReads {
  readonly storage: Partial<Pick<RecoveredHubStorage, "reviewerHealth">>;
  readonly repoNames: ReadonlyMap<string, string>;
}

const reviewerAlarmKey = (repositoryId: string, since: number) =>
  `reviewer-silent:${repositoryId}:${since}`;

const canSeeReviewerAlarm = (viewer: LiveViewerGrant, repo: string) =>
  holdsOn(viewer, "health.read", repo);

export function activeReviewerAlarm(
  env: ReviewerAlarmReads,
  viewer: LiveViewerGrant,
  event: Pick<PushCandidateEvent, "workId" | "repoId" | "dedupKey">,
): boolean {
  const repositoryId = event.workId.slice("reviewer:".length);
  if (
    !event.workId.startsWith("reviewer:") ||
    env.repoNames.get(repositoryId) !== event.repoId ||
    !canSeeReviewerAlarm(viewer, event.repoId)
  )
    return false;
  const since = env.storage.reviewerHealth?.(
    GITHUB_FORGE,
    repositoryId,
  )?.silentSinceMs;
  return (
    since != null && event.dedupKey === reviewerAlarmKey(repositoryId, since)
  );
}

export function ingestReviewerAlarms(
  {
    storage,
    repoNames,
    store,
  }: ReviewerAlarmReads & { readonly store: PushStore },
  subs: readonly StoredPushSubscription[],
  viewerOf: (sub: StoredPushSubscription) => LiveViewerGrant | undefined,
  nowMs: number,
) {
  for (const [repositoryId, repoId] of repoNames) {
    const since = storage.reviewerHealth?.(
      GITHUB_FORGE,
      repositoryId,
    )?.silentSinceMs;
    if (since == null) continue;
    store.commitReviewerAlarm(
      repositoryId,
      since,
      () => {
        const entries: StoredPendingPush[] = [];
        for (const sub of subs) {
          if (!sub.eventKinds.includes("reviewer-silent")) continue;
          const viewer = viewerOf(sub);
          if (!viewer || !canSeeReviewerAlarm(viewer, repoId)) continue;
          entries.push({
            subscriptionId: sub.subscriptionId,
            dedupKey: reviewerAlarmKey(repositoryId, since),
            workId: `reviewer:${repositoryId}`,
            repoId,
            kind: "reviewer-silent",
            path: "/#health",
            serial: 0,
            enqueuedAtMs: nowMs,
          });
        }
        return entries;
      },
      nowMs,
    );
  }
}

/** Keep Health notifications and questions out of mixed work summaries. */
export function notificationBatches(events: readonly PushCandidateEvent[]) {
  return [
    ...topicBatches(events),
    events.filter(({ kind }) => kind === "token-renewal"),
    ...events
      .filter(({ kind }) => kind === "reviewer-silent")
      .map((event) => [event]),
    events.filter(
      ({ kind }) =>
        kind !== "token-renewal" &&
        kind !== "reviewer-silent" &&
        kind !== "topic-questions",
    ),
  ];
}

export function hasReviewerAlarm(
  db: Database,
  instanceId: string,
  repoId: string,
  incidentMs: number,
): boolean {
  return !!db
    .query(
      "SELECT 1 FROM push_reviewer_alarm WHERE instance_id=? AND repo_id=? AND incident_ms=?",
    )
    .get(instanceId, repoId, incidentMs);
}

export function rememberReviewerAlarm(
  db: Database,
  instanceId: string,
  repoId: string,
  incidentMs: number,
): boolean {
  return (
    db.run(
      `INSERT INTO push_reviewer_alarm(instance_id, repo_id, incident_ms)
     VALUES (?, ?, ?)
     ON CONFLICT(instance_id, repo_id) DO UPDATE SET incident_ms=excluded.incident_ms
     WHERE push_reviewer_alarm.incident_ms<>excluded.incident_ms`,
      [instanceId, repoId, incidentMs],
    ).changes !== 0
  );
}
