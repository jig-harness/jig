/**
 * A drive's per-round pass session ids, on its launch record: the `sessions`
 * column of the `launches` table, a JSON list of `{round, session, at}`, one
 * entry per pass in the order the passes started. A run is found in its
 * vendor's transcripts by its session id (design/dispatched-sessions.md §
 * How long transcripts are kept). Under the dispatcher, `drive.ts` records
 * a Claude Code review or repair pass's session id at spawn, or a Codex
 * pass's id when its startup output identifies the session. A pass that
 * runs again on the same round adds an entry of its own.
 *
 * The driver is the column's one writer. It writes only on a record that is
 * a drive's launch of the same pull request, so a drive armed by hand inside
 * another dispatched session, which inherits that session's `JIG_LAUNCH`,
 * never writes on that session's record.
 */
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { currentIso } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import {
  matchesLaunchIdentity,
  type LaunchIdentityRow,
} from "./launch-identity.ts";
import { existingStateDb, inTransaction } from "./state.ts";

/** One pass's session, as the launch record keeps it. */
export interface RoundSession {
  round: number;
  session: string;
  /** When the pass started. */
  at: string;
}

/** The most entries a record keeps; the oldest go first past it. */
export const ROUND_SESSIONS_MAX = 100;

/** A vendor's session id as a pass is given one: no space, no control character. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isRoundSession(value: unknown): value is RoundSession {
  return (
    isMapping(value) &&
    Number.isSafeInteger(value.round) &&
    typeof value.session === "string" &&
    typeof value.at === "string"
  );
}

/** A record's sessions as the column keeps them; none when it holds none, or they do not read. */
export function readRoundSessions(
  json: string | null | undefined,
): RoundSession[] {
  if (json == null) return [];
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    swallow(error, "a launch record's round sessions do not read");
    return [];
  }
  return Array.isArray(value) ? value.filter(isRoundSession) : [];
}

/** Whether a record's sessions column is empty or a JSON list of sessions that each read, so rewriting the list loses none. */
function sessionsRead(json: string | null): boolean {
  if (json === null) return true;
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) && value.every(isRoundSession);
  } catch (error) {
    swallow(error, "a launch record's round sessions do not read");
    return false;
  }
}

/** Whether a launch record's JSON is a drive's launch of pull request `pr`. */
type SessionRow = LaunchIdentityRow & {
  record: string;
  sessions: string | null;
};
function drivesPr(row: SessionRow, pr: number): boolean {
  let value: unknown;
  try {
    value = JSON.parse(row.record);
  } catch (error) {
    swallow(error, "a launch record does not read");
    return false;
  }
  return (
    isMapping(value) &&
    matchesLaunchIdentity(row, value) &&
    (value.action === "rearm" || value.action === "takeover") &&
    value.pr === pr
  );
}

/**
 * Add round `round`'s pass session `session` to record `id`, a drive's
 * launch of pull request `pr`; `null` when it was written, otherwise why
 * nothing was: no state database, no such record, a record that is not that
 * drive's, sessions already kept that do not read (never written over), or
 * a session id that is not one.
 */
export function recordRoundSession(
  id: string,
  pr: number,
  round: number,
  session: string,
  root = stateRoot(),
  at = currentIso(),
): string | null {
  if (!SESSION_ID.test(session) || !Number.isSafeInteger(round))
    return "the pass's session id is not one";
  const db = existingStateDb(root);
  if (db === null) return "there is no dispatch state database";
  return inTransaction(db, () => {
    const row = db
      .query(
        "SELECT id, repo, action, pr, item, created_at, record, sessions FROM launches WHERE id = ?",
      )
      .get(id) as SessionRow | null;
    if (row === null) return "there is no such launch record";
    if (!drivesPr(row, pr)) return "it is not this drive's record";
    if (!sessionsRead(row.sessions))
      return "the sessions it keeps do not read, and are left as they are";
    const sessions = [
      ...readRoundSessions(row.sessions),
      { round, session, at },
    ].slice(-ROUND_SESSIONS_MAX);
    db.query("UPDATE launches SET sessions = ? WHERE id = ?").run(
      JSON.stringify(sessions),
      id,
    );
    return null;
  });
}
