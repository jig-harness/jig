// Scope: the teams that the directory keeps: each one's latest `team` event. A
// team says which group values of the company's provider make somebody a member,
// and which shared machines the members see. Who is a member is not stored: it
// follows from the groups of a person's open session. A row that does not read
// as a team is damaged. It shows its machines to nobody and stops nobody else.
import { sql } from "drizzle-orm/sql";
import type { GroupTeam } from "../core/viewer/group-access.ts";
import { first, type Queries, storedInteger } from "./connection.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

export interface StoredTeam extends GroupTeam {
  readonly version: 1;
  readonly status: "active" | "removed";
  readonly revision: number;
  /** Who made this change: the account on the server, or with a token the
   * person whose token it was. */
  readonly actor: string;
  readonly tokenId?: string;
}

const isText = (value: unknown) => typeof value === "string";
const isTexts = (value: unknown) => Array.isArray(value) && value.every(isText);

/** Every field of the record, so that a new one doesn't compile until it is
 * checked here. */
const FIELDS: Readonly<
  Record<
    Exclude<keyof Required<StoredTeam>, "teamId">,
    (value: unknown) => boolean
  >
> = {
  version: (value) => value === 1,
  status: (value) => value === "active" || value === "removed",
  revision: (value) => Number.isSafeInteger(value) && Number(value) >= 1,
  actor: isText,
  tokenId: (value) => value === undefined || isText(value),
  groups: isTexts,
  hostIds: isTexts,
};

/** The team stored under this name, or undefined when the row is damaged. A
 * text in the place of a list would match parts of a group's name. */
export function teamOf(teamId: string, stored: string): StoredTeam | undefined {
  const value = parseStoredJson(stored);
  if (typeof value !== "object" || value === null) return undefined;
  const body = value as Readonly<Record<string, unknown>>;
  return body.teamId === teamId &&
    Object.entries(FIELDS).every(([field, check]) => check(body[field]))
    ? (value as StoredTeam)
    : undefined;
}

const newest = (db: Queries) =>
  db
    .all<{ id: string; revision: bigint; body: string }>(
      sql`SELECT entity AS id,revision,body FROM event_record AS e
        WHERE p='directory' AND family='team'
          AND revision=(SELECT max(revision) FROM event_record
            WHERE p='directory' AND family='team' AND entity=e.entity)
        ORDER BY entity`,
    )
    .map(({ id, revision, body }) => ({
      id,
      revision,
      team: teamOf(id, body),
    }));

export const readTeams = (db: Queries): readonly StoredTeam[] =>
  newest(db).flatMap(({ team }) => (team?.status === "active" ? [team] : []));

/** The names of the teams whose rows are damaged. */
export const readDamagedTeams = (db: Queries): readonly string[] =>
  newest(db).flatMap(({ id, team }) => (team ? [] : [id]));

/** What is stored under one name, removed or not. The revision comes from its
 * own column, so a damaged row can be replaced. */
export function readTeam(db: Queries, teamId: string) {
  const row = first<{ revision: bigint; body: string }>(
    db,
    sql`SELECT revision,body FROM event_record
      WHERE p='directory' AND family='team' AND entity=${teamId}
      ORDER BY revision DESC LIMIT 1`,
  );
  return (
    row && {
      revision: storedInteger(row.revision, "event_record.revision", 1),
      team: teamOf(teamId, row.body),
    }
  );
}

/** Every team that stands, by name, also one whose row is damaged. */
export const readTeamRows = (db: Queries) =>
  newest(db)
    .filter(({ team }) => team?.status !== "removed")
    .map(({ id, revision, team }) => ({
      teamId: id,
      revision: storedInteger(revision, "event_record.revision", 1),
      team,
    }));

/** Where a page of the history ended. */
export interface TeamChangePosition {
  readonly atMs: number;
  readonly teamId: string;
  readonly revision: number;
}

/** The changes of all teams after this position, the newest first, each with
 * the one before it. A damaged row has no team. */
export const readTeamChanges = (
  db: Queries,
  limit: number,
  after?: TeamChangePosition,
) =>
  db
    .all<{
      id: string;
      revision: bigint;
      at: bigint;
      body: string;
      prior: string | null;
    }>(
      // The page first, and only then the change before each of its rows. Joined
      // before the limit, a database without statistics compares every change
      // with every other one.
      sql`SELECT e.id AS id,e.revision AS revision,e.at AS at,e.body AS body,
          (SELECT b.body FROM event_record AS b WHERE b.p='directory' AND
            b.family='team' AND b.entity=e.id AND b.revision=e.revision-1) AS prior
        FROM (SELECT entity AS id,revision,occurred_ms AS at,body FROM event_record
          WHERE p='directory' AND family='team' AND ${
            after
              ? sql`(occurred_ms<${after.atMs} OR (occurred_ms=${after.atMs} AND
                  (entity>${after.teamId} OR (entity=${after.teamId} AND revision<${after.revision}))))`
              : sql`1=1`
          }
          ORDER BY occurred_ms DESC,entity,revision DESC LIMIT ${limit}) AS e
        ORDER BY e.at DESC,e.id,e.revision DESC`,
    )
    .map(({ id, revision, at, body, prior }) => ({
      teamId: id,
      revision: storedInteger(revision, "event_record.revision", 1),
      atMs: storedInteger(at, "event_record.occurred_ms"),
      team: teamOf(id, body),
      before: prior === null ? undefined : teamOf(id, prior),
    }));

/** The team as one of its changes left it. */
export function readTeamAt(db: Queries, teamId: string, revision: number) {
  const row = first<{ body: string }>(
    db,
    sql`SELECT body FROM event_record WHERE p='directory' AND family='team'
      AND entity=${teamId} AND revision=${revision}`,
  );
  return row && teamOf(teamId, row.body);
}

/** What the key of a write was used for. */
export interface TeamWrite {
  readonly version: 1;
  /** Of everything that the write asked for. */
  readonly digest: string;
  readonly teamId: string;
  readonly revision: number;
}
/** Another person's same key is another one. */
export const teamWriteName = (principalId: string, key: string) =>
  digestBytes(new TextEncoder().encode(canonicalJson([principalId, key])));

/** What this key was used for. A row that does not read still spent it, so it
 * answers as a digest that no write has. */
export function readTeamWrite(db: Queries, name: string) {
  const row = first<{ body: string }>(
    db,
    sql`SELECT body FROM event_record WHERE p='directory'
      AND family='team-write' AND entity=${name}`,
  );
  if (!row) return undefined;
  const { digest, teamId, revision } = Object(parseStoredJson(row.body));
  return isText(digest) && isText(teamId) && Number.isSafeInteger(revision)
    ? {
        digest: digest as string,
        teamId: teamId as string,
        revision: Number(revision),
      }
    : { digest: "", teamId: "", revision: 0 };
}

export const teamWritesSince = (
  db: Queries,
  principalId: string,
  sinceMs: number,
) =>
  Number(
    first<{ n: bigint }>(
      db,
      sql`SELECT count(*) AS n FROM event_record WHERE p='directory'
        AND family='team-write' AND binding=${principalId} AND occurred_ms>${sinceMs}`,
    )?.n ?? 0,
  );

/** Let go of what is older than this: a key, and a change of a team that a
 * later one, as old, replaced. The newest change of a team always stays. */
export function forgetTeamChanges(tx: Queries, beforeMs: number) {
  tx.run(sql`DELETE FROM event_record WHERE p='directory' AND family='team-write'
    AND occurred_ms<${beforeMs}`);
  tx.run(sql`DELETE FROM event_record AS e WHERE p='directory' AND family='team'
    AND occurred_ms<${beforeMs} AND EXISTS(SELECT 1 FROM event_record AS n
      WHERE n.p='directory' AND n.family='team' AND n.entity=e.entity
        AND n.revision>e.revision AND n.occurred_ms<${beforeMs})`);
}
