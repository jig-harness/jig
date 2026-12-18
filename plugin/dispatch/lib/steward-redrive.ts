/** Guards and durable limits for the steward's extra CI flake re-drive. */
import { isMapping } from "../../shared/config-layers.ts";
import type { StewardSettings } from "./steward-config.ts";
import type { StewardKindName } from "../../shared/records/steward-record-values.ts";
import { stateRoot } from "../receipts.ts";
import { parseMs } from "../../shared/time.ts";
import { stateDb } from "./state.ts";
import type {
  CheckHistory,
  PullRequestChecks,
} from "./steward-evidence-forge.ts";

/** An extra flake re-drive is deliberately rarer than the repository's normal CI allowance. */
const STEWARD_REDRIVE_WEEKLY_CAP = 3;
const WEEK_MS = 7 * 86_400_000;

const passed = (conclusion: string | null) => conclusion === "success";
const failed = (conclusion: string | null) =>
  conclusion !== null &&
  !["success", "neutral", "skipped", "pending"].includes(conclusion);

function passedOnBase(history: CheckHistory): boolean {
  return history.base.some((run) => passed(run.conclusion));
}

function passedOnHead(history: CheckHistory): boolean {
  return history.head.some((run) => passed(run.conclusion));
}

/** A later successful run must answer a failure that existed when this drive stopped. */
function recoveredAfterStop(history: CheckHistory, heartbeat: string): boolean {
  const stopped = parseMs(heartbeat);
  if (!Number.isFinite(stopped)) return false;
  const at = (value: string | undefined) =>
    value === undefined ? Number.NaN : parseMs(value);
  const atStop = history.head
    .filter((run) => at(run.at) <= stopped)
    .sort((a, b) => at(b.at) - at(a.at))[0];
  return (
    atStop !== undefined &&
    failed(atStop.conclusion) &&
    history.head.some((run) => passed(run.conclusion) && at(run.at) > stopped)
  );
}

/**
 * Whether the forge history establishes a flake without reading the
 * steward's explanation. A current failed check may have passed on the base
 * or another run of this head. When a later successful retry superseded the
 * failure, `failures` retains that check and ties the failure/recovery pair
 * to the drive's heartbeat, so an unrelated old run cannot authorize it.
 */
export function passedFailingCheck(
  checks: Pick<PullRequestChecks, "truncated" | "failing"> & {
    failures?: readonly CheckHistory[];
  },
  heartbeat?: string,
): boolean {
  if (checks.truncated) return false;
  const sound = (history: CheckHistory) => history.source !== "check:unknown";
  const failures = checks.failures ?? [];
  // Every check that contributed to the stop needs its own positive evidence:
  // a current failure that passed elsewhere, or a failure a later run answered.
  const stillFailing = checks.failing.every(
    (history) =>
      sound(history) && (passedOnBase(history) || passedOnHead(history)),
  );
  if (!stillFailing) return false;
  if (checks.failing.length > 0 && heartbeat === undefined) return true;
  const answered = failures.every(
    (history) =>
      sound(history) &&
      (passedOnBase(history) ||
        (heartbeat !== undefined && recoveredAfterStop(history, heartbeat))),
  );
  if (checks.failing.length > 0) return answered || failures.length === 0;
  return heartbeat !== undefined && failures.length > 0 && answered;
}

// Accepted records and reservations consume the guard even if the launch's
// receipt is later pruned. Refusals and released reservations spend nothing.
const ACTIVE_REDRIVE = `
  r.applied = 1 AND (r.effect IS NULL OR r.effect NOT IN ('refused', 'redrive-cap'))
`;

function redrivesInWeek(
  db: ReturnType<typeof stateDb>,
  repo: string,
  nowMs: number,
): number {
  const row = db
    .query(
      `SELECT COUNT(*) AS count FROM steward_records r
       WHERE r.repo = ? AND json_extract(r.value, '$.kind') = 'redrive'
         AND (${ACTIVE_REDRIVE}) AND r.effect_at_ms > ? AND r.effect_at_ms <= ?`,
    )
    .get(repo, nowMs - WEEK_MS, nowMs) as { count: number };
  return row.count;
}

function usedHead(
  db: ReturnType<typeof stateDb>,
  repo: string,
  pr: number,
  change: string,
): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM steward_records r JOIN steward_runs s ON s.id = r.run
       WHERE r.repo = ? AND json_extract(r.value, '$.kind') = 'redrive'
         AND json_extract(r.value, '$.target') = ? AND (${ACTIVE_REDRIVE})
         AND EXISTS (
           SELECT 1 FROM json_each(s.digest, '$.drives') d
           WHERE json_extract(d.value, '$.number') = ?
             AND json_extract(d.value, '$.stewardRedrive.change') = ?
         )
       LIMIT 1`,
      )
      .get(repo, `PR #${pr}`, pr, change) !== null
  );
}

export function stewardRedroveHead(
  repo: string,
  pr: number,
  change: string,
  root = stateRoot(),
): boolean {
  return usedHead(stateDb(root), repo, pr, change);
}

/** Reserve both allowances atomically before an extra drive can start. */
export function reserveStewardRedrive(
  id: number,
  repo: string,
  pr: number,
  change: string,
  nowMs: number,
  root = stateRoot(),
): "reserved" | "claimed" | "head" | "cap" {
  const db = stateDb(root);
  return db
    .transaction(() => {
      const spend = db.query(
        "UPDATE steward_records SET applied = 1, effect_at_ms = ? WHERE id = ? AND applied = 0",
      );
      const refuse = (effect: string) =>
        db
          .query(
            "UPDATE steward_records SET applied = 1, effect = ?, effect_at_ms = ? WHERE id = ? AND applied = 0",
          )
          .run(effect, nowMs, id).changes;
      if (usedHead(db, repo, pr, change))
        return refuse("refused") ? "head" : "claimed";
      if (redrivesInWeek(db, repo, nowMs) >= STEWARD_REDRIVE_WEEKLY_CAP)
        return refuse("redrive-cap") ? "cap" : "claimed";
      return spend.run(nowMs, id).changes ? "reserved" : "claimed";
    })
    .immediate();
}

/** Whether the host remit names the widened `kind` and the repository's base configuration permits it. */
export function stewardRemitAllows(
  kind: StewardKindName,
  settings: StewardSettings | undefined,
  values: Record<string, unknown>,
): boolean {
  if (!settings?.enabled || !settings.remit?.includes(kind)) return false;
  const autonomy = values.autonomy;
  if (!isMapping(autonomy)) return false;
  const level = autonomy.level ?? undefined;
  const ceiling = autonomy.max_level ?? level;
  return (
    (ceiling === "unattended" || ceiling === "wide") &&
    (level === undefined ||
      level === "attended" ||
      level === "unattended" ||
      (level === "wide" && ceiling === "wide"))
  );
}

/** The maximum authority the repository's base configuration permits for a widened steward record. */
export function stewardRedriveAllowed(
  settings: StewardSettings | undefined,
  values: Record<string, unknown>,
): boolean {
  return stewardRemitAllows("redrive", settings, values);
}
