// Scope: Web Push state machine and authorization for per-owner GitHub token
// renewal alarms and all-clear recovery notices. Persists one incident counter
// per owner in the companion push database so repeated failures send one alarm,
// recovery without restart sends one all-clear, and restarts never duplicate.
import type { Database } from "bun:sqlite";
import type { PushAlertState } from "@jig/protocol/web-push";
import type { SourcesConfig } from "../program/sources-config.ts";
import { inspectTokenRenewals } from "../program/token-renewal-health.ts";
import type { StoredViewer } from "../storage/viewers.ts";
import type { StoredPendingPush, StoredPushSubscription } from "./store.ts";

const TOKEN_ALARM_WORK_PREFIX = "token-renewal:";

export interface TokenAlarmTransition {
  readonly ownerId: string;
  readonly alert: PushAlertState;
  readonly incident: number;
}

/** Creates the token-alarm incident table and adds the optional `alert` column
 * on `push_pending` in a way older Hubs tolerate cleanly. */
export function initTokenAlarmStore(db: Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS push_token_alarm (
  instance_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  incident INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(instance_id, owner_id)
);`);
  const columns = db
    .query<{ name: string }, []>("PRAGMA table_info(push_pending)")
    .all();
  if (!columns.some(({ name }) => name === "alert"))
    db.exec("ALTER TABLE push_pending ADD COLUMN alert TEXT");
}

/** Reconciles each owner's current alarm state against stored incident state,
 * returning only transitions (0->1 alarm, 1->0 clear). */
export function reconcileTokenAlarmRows(
  db: Database,
  instanceId: string,
  states: readonly { readonly ownerId: string; readonly alarmed: boolean }[],
): readonly TokenAlarmTransition[] {
  if (states.length === 0) return [];
  return db
    .transaction(() => {
      const transitions: TokenAlarmTransition[] = [];
      for (const { ownerId, alarmed } of states) {
        const row = db
          .query<{ incident: number; active: number }, [string, string]>(
            "SELECT incident, active FROM push_token_alarm WHERE instance_id=? AND owner_id=?",
          )
          .get(instanceId, ownerId);
        if (!row) {
          const incident = alarmed ? 1 : 0;
          db.run(
            "INSERT INTO push_token_alarm(instance_id, owner_id, incident, active) VALUES (?, ?, ?, ?)",
            [instanceId, ownerId, incident, alarmed ? 1 : 0],
          );
          if (alarmed) transitions.push({ ownerId, alert: "alarm", incident });
        } else if (Number(row.active) === 0 && alarmed) {
          const incident = Number(row.incident) + 1;
          db.run(
            "UPDATE push_token_alarm SET incident=?, active=1 WHERE instance_id=? AND owner_id=?",
            [incident, instanceId, ownerId],
          );
          transitions.push({ ownerId, alert: "alarm", incident });
        } else if (Number(row.active) === 1 && !alarmed) {
          const incident = Number(row.incident);
          db.run(
            "UPDATE push_token_alarm SET active=0 WHERE instance_id=? AND owner_id=?",
            [instanceId, ownerId],
          );
          transitions.push({ ownerId, alert: "clear", incident });
        }
      }
      return transitions;
    })
    .immediate();
}

export function ownerReposMap(
  sources: SourcesConfig | undefined,
): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, string[]>();
  for (const repo of sources?.github?.repositories ?? []) {
    const slug = `${repo.owner}/${repo.name}`.toLowerCase();
    const list = map.get(repo.ownerId);
    if (list) list.push(slug);
    else map.set(repo.ownerId, [slug]);
  }
  return map;
}

/** A viewer may receive a token renewal notice for an owner only when their
 * grant includes `health.read` and at least one repository of that owner. */
export function canSeeTokenAlarm(
  viewer: StoredViewer,
  workId: string,
  ownerRepos: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (!viewer.capabilities.includes("health.read")) return false;
  if (!workId.startsWith(TOKEN_ALARM_WORK_PREFIX)) return false;
  const ownerId = workId.slice(TOKEN_ALARM_WORK_PREFIX.length);
  const repos = ownerRepos.get(ownerId) ?? [];
  return repos.some((repo) => viewer.repositories.includes(repo));
}

export function collectTokenAlarmPending(input: {
  readonly sources: SourcesConfig;
  readonly subs: readonly StoredPushSubscription[];
  readonly viewerOf: (viewerId: string) => StoredViewer | undefined;
  readonly reconcile: (
    states: readonly { readonly ownerId: string; readonly alarmed: boolean }[],
  ) => readonly TokenAlarmTransition[];
  readonly ownerRepos: ReadonlyMap<string, readonly string[]>;
  readonly nowMs: number;
}): readonly StoredPendingPush[] {
  const { sources, subs, viewerOf, reconcile, ownerRepos, nowMs } = input;
  const inspected = inspectTokenRenewals(sources, nowMs);
  if (inspected.length === 0) return [];
  const transitions = reconcile(
    inspected.map(({ ownerId, alarmed }) => ({ ownerId, alarmed })),
  );
  if (transitions.length === 0 || subs.length === 0) return [];

  const rows: StoredPendingPush[] = [];
  for (const { ownerId, alert, incident } of transitions) {
    const workId = `${TOKEN_ALARM_WORK_PREFIX}${ownerId}`;
    const repoId = ownerRepos.get(ownerId)?.[0] ?? ownerId;
    const dedupKey = `token-renewal:${ownerId}:${incident}:${alert}`;
    for (const sub of subs) {
      if (!sub.eventKinds.includes("token-renewal")) continue;
      const viewer = viewerOf(sub.viewer);
      if (!viewer || !canSeeTokenAlarm(viewer, workId, ownerRepos)) continue;
      rows.push({
        subscriptionId: sub.subscriptionId,
        dedupKey,
        workId,
        repoId,
        kind: "token-renewal",
        alert,
        path: "/#health",
        serial: 0,
        enqueuedAtMs: nowMs,
      });
    }
  }
  return rows;
}
