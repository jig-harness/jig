// Scope: the teams that the directory keeps: each one's latest `team` event. A
// team says which group values of the company's provider make somebody a member,
// and which shared machines the members see. Who is a member is not stored: it
// follows from the groups of a person's open session. A row that does not read
// as a team is damaged. It shows its machines to nobody and stops nobody else.
import { sql } from "drizzle-orm/sql";
import type { GroupTeam } from "../core/viewer/group-access.ts";
import { first, type Queries, storedInteger } from "./connection.ts";
import { parseStoredJson } from "./records.ts";

export interface StoredTeam extends GroupTeam {
  readonly version: 1;
  readonly status: "active" | "removed";
  readonly revision: number;
  /** Who made this change. */
  readonly actor: string;
}

const isText = (value: unknown) => typeof value === "string";
const isTexts = (value: unknown) => Array.isArray(value) && value.every(isText);

/** Every field of the record, so that a new one doesn't compile until it is
 * checked here. */
const FIELDS: Readonly<
  Record<Exclude<keyof StoredTeam, "teamId">, (value: unknown) => boolean>
> = {
  version: (value) => value === 1,
  status: (value) => value === "active" || value === "removed",
  revision: (value) => Number.isSafeInteger(value) && Number(value) >= 1,
  actor: isText,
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
    .all<{ id: string; body: string }>(
      sql`SELECT entity AS id,body FROM event_record AS e
        WHERE p='directory' AND family='team'
          AND revision=(SELECT max(revision) FROM event_record
            WHERE p='directory' AND family='team' AND entity=e.entity)
        ORDER BY entity`,
    )
    .map(({ id, body }) => ({ id, team: teamOf(id, body) }));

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
