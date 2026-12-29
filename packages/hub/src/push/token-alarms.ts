import type { PushStore } from "./store.ts";
// Scope: Web Push state machine and authorization for per-owner GitHub token
// renewal alarms, raised also while GitHub refuses the owner's token or a
// tracker the Hub's key, and all-clear recovery notices. Commits incident transitions
// and pending notices in one SQLite transaction so restarts never lose or
// duplicate notices, and verifies currency before sending.
import type { Database } from "bun:sqlite";
import type { PushAlertState } from "@jig/protocol/web-push";
import { holdsOn } from "../core/viewer/access.ts";
import type { LiveViewerGrant } from "../core/viewer/ports.ts";
import type { SourceRefusals } from "../program/credential-refusals.ts";
import type { SourcesConfig } from "../program/sources-config.ts";
import { inspectTokenRenewals } from "../program/token-renewal-health.ts";
import { trackerCredentials } from "../program/tracker-credentials.ts";
import type { StoredPendingPush, StoredPushSubscription } from "./store.ts";

const TOKEN_ALARM_WORK_PREFIX = "token-renewal:";

export interface TokenAlarmTransition {
  readonly ownerId: string;
  readonly alert: PushAlertState;
  readonly incident: number;
}

export interface TokenAlarmStateRow {
  readonly incident: number;
  readonly active: boolean;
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

function reconcileOneOwner(
  db: Database,
  instanceId: string,
  ownerId: string,
  alarmed: boolean,
): TokenAlarmTransition | undefined {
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
    return alarmed ? { ownerId, alert: "alarm", incident } : undefined;
  }
  const active = Number(row.active) !== 0;
  if (!active && alarmed) {
    const incident = Number(row.incident) + 1;
    db.run(
      "UPDATE push_token_alarm SET incident=?, active=1 WHERE instance_id=? AND owner_id=?",
      [incident, instanceId, ownerId],
    );
    return { ownerId, alert: "alarm", incident };
  }
  if (active && !alarmed) {
    const incident = Number(row.incident);
    db.run(
      "UPDATE push_token_alarm SET active=0 WHERE instance_id=? AND owner_id=?",
      [instanceId, ownerId],
    );
    return { ownerId, alert: "clear", incident };
  }
  return undefined;
}

/** Atomically reconciles every owner's alarm state and inserts pending push
 * rows for any emitted transitions inside ONE SQLite transaction. */
export function commitTokenAlarmTransitions(input: {
  readonly db: Database;
  readonly instanceId: string;
  readonly states: readonly {
    readonly ownerId: string;
    readonly alarmed: boolean;
  }[];
  readonly buildRows: (
    transitions: readonly TokenAlarmTransition[],
  ) => readonly StoredPendingPush[];
  readonly maxPendingPerSub: number;
  readonly nowMs: number;
}): void {
  const { db, instanceId, states, buildRows, maxPendingPerSub, nowMs } = input;
  if (states.length === 0) return;
  db.transaction(() => {
    const transitions: TokenAlarmTransition[] = [];
    for (const { ownerId, alarmed } of states) {
      const next = reconcileOneOwner(db, instanceId, ownerId, alarmed);
      if (next) transitions.push(next);
    }
    if (transitions.length === 0) return;
    const entries = buildRows(transitions);
    const touchedSubs = new Set<string>();
    for (const entry of entries) {
      const exists = db
        .query<{ one: number }, [string, string]>(
          "SELECT 1 AS one FROM push_subscription WHERE instance_id=? AND subscription_id=?",
        )
        .get(instanceId, entry.subscriptionId);
      if (!exists) continue;
      touchedSubs.add(entry.subscriptionId);
      db.run(
        `INSERT OR IGNORE INTO push_pending(
           instance_id, subscription_id, dedup_key, work_id, repo_id,
           kind, path, serial, requires_host_id, alert, enqueued_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          instanceId,
          entry.subscriptionId,
          entry.dedupKey,
          entry.workId,
          entry.repoId,
          entry.kind,
          entry.path,
          entry.serial,
          entry.requiresHostId ?? null,
          entry.alert ?? null,
          nowMs,
        ],
      );
    }
    for (const subId of touchedSubs) {
      db.run(
        `DELETE FROM push_pending WHERE rowid IN (
           SELECT rowid FROM push_pending
           WHERE instance_id=? AND subscription_id=?
           ORDER BY enqueued_at_ms DESC, rowid DESC LIMIT -1 OFFSET ?
         )`,
        [instanceId, subId, maxPendingPerSub],
      );
    }
  }).immediate();
}

export function readTokenAlarmState(
  db: Database,
  instanceId: string,
  ownerId: string,
): TokenAlarmStateRow | null {
  const row = db
    .query<{ incident: number; active: number }, [string, string]>(
      "SELECT incident, active FROM push_token_alarm WHERE instance_id=? AND owner_id=?",
    )
    .get(instanceId, ownerId);
  return row
    ? { incident: Number(row.incident), active: Number(row.active) !== 0 }
    : null;
}

export function ownerIdOfTokenWork(workId: string): string | undefined {
  return workId.startsWith(TOKEN_ALARM_WORK_PREFIX)
    ? workId.slice(TOKEN_ALARM_WORK_PREFIX.length)
    : undefined;
}

/** Verifies that a queued token-renewal notice still matches the owner's
 * current incident state (dropping stale alarms after recovery or stale clears
 * after a newer failure). */
export function isTokenAlarmCurrent(
  state: TokenAlarmStateRow | null,
  dedupKey: string,
): boolean {
  if (!state) return false;
  const parts = dedupKey.split(":");
  const alert = parts.at(-1);
  const incident = Number(parts.at(-2));
  if (!Number.isSafeInteger(incident) || incident !== state.incident)
    return false;
  if (alert === "alarm") return state.active;
  if (alert === "clear") return !state.active;
  return false;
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
  for (const { alarmId, repoIds } of sources ? trackerCredentials(sources) : [])
    map.set(alarmId, [...repoIds]);
  return map;
}

/** A viewer may receive a notice for an owner's or a tracker's token only when
 * their grant includes `health.read` and at least one repository read with it. */
export function canSeeTokenAlarm(
  viewer: LiveViewerGrant,
  workId: string,
  ownerRepos: ReadonlyMap<string, readonly string[]>,
): boolean {
  const ownerId = ownerIdOfTokenWork(workId);
  if (!ownerId) return false;
  const repos = ownerRepos.get(ownerId) ?? [];
  return repos.some((repo) => holdsOn(viewer, "health.read", repo));
}

/** The alarm state of each tracker's key. One that has not answered since the
 * start is left out, as an owner is. */
const trackerAlarmStates = (
  sources: SourcesConfig,
  refusals: SourceRefusals | undefined,
) =>
  trackerCredentials(sources).flatMap(({ kind, alarmId }) =>
    refusals?.trackerKnown(kind)
      ? [
          {
            ownerId: alarmId,
            alarmed: refusals.trackerSince(kind) !== undefined,
          },
        ]
      : [],
  );

/** Current alarm state for every configured GitHub owner, including owners
 * reverted to a static token with no sidecar (`alarmed: false`). An owner
 * whose files raise nothing and whom GitHub has not answered since the start
 * is left out: an incident raised before a restart then neither clears nor
 * repeats until GitHub answers. */
function ownerAlarmStates(
  sources: SourcesConfig,
  nowMs: number,
  refusals?: SourceRefusals,
): readonly { readonly ownerId: string; readonly alarmed: boolean }[] {
  const inspected = new Map(
    inspectTokenRenewals(sources, nowMs, undefined, refusals?.githubSince).map(
      ({ ownerId, alarmed }) => [ownerId, alarmed],
    ),
  );
  return (sources.github?.owners ?? []).flatMap(({ ownerId }) => {
    const alarmed = inspected.get(ownerId) ?? false;
    return alarmed || !refusals || refusals.githubKnown(ownerId)
      ? [{ ownerId, alarmed }]
      : [];
  });
}

function buildTokenAlarmRows(input: {
  readonly transitions: readonly TokenAlarmTransition[];
  readonly subs: readonly StoredPushSubscription[];
  readonly viewerOf: (
    sub: StoredPushSubscription,
  ) => LiveViewerGrant | undefined;
  readonly ownerRepos: ReadonlyMap<string, readonly string[]>;
  readonly nowMs: number;
}): readonly StoredPendingPush[] {
  const { transitions, subs, viewerOf, ownerRepos, nowMs } = input;
  if (transitions.length === 0 || subs.length === 0) return [];
  const rows: StoredPendingPush[] = [];
  for (const { ownerId, alert, incident } of transitions) {
    const workId = `${TOKEN_ALARM_WORK_PREFIX}${ownerId}`;
    const repoId = ownerRepos.get(ownerId)?.[0] ?? ownerId;
    const dedupKey = `token-renewal:${ownerId}:${incident}:${alert}`;
    for (const sub of subs) {
      if (!sub.eventKinds.includes("token-renewal")) continue;
      const viewer = viewerOf(sub);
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

export function ingestTokenAlarms({
  sources,
  commit,
  refusals,
  ...input
}: Omit<Parameters<typeof buildTokenAlarmRows>[0], "transitions"> & {
  readonly sources: SourcesConfig | undefined;
  readonly commit: PushStore["commitTokenAlarms"];
  /** The credentials a source refuses now. */
  readonly refusals?: SourceRefusals | undefined;
}): void {
  if (!sources) return;
  const states = [
    ...ownerAlarmStates(sources, input.nowMs, refusals),
    ...trackerAlarmStates(sources, refusals),
  ];
  if (!states.length) return;
  commit(
    states,
    (transitions) => buildTokenAlarmRows({ ...input, transitions }),
    input.nowMs,
  );
}
