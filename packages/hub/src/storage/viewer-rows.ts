// Scope: find the stored rows about viewers that no longer read as this
// release writes them: grants, profiles, the group mapping, tokens, sessions
// and work requests. It tells their kind and number and nothing they hold.
import { sql } from "drizzle-orm/sql";
import { HubStorageError, type Queries, readQuery } from "./connection.ts";
import { parseStoredJson } from "./records.ts";
import { decodeRequest, type StoredControl } from "./viewer-request.ts";

export const VIEWER_ROW_KINDS = [
  "grant",
  "profile",
  "group-mapping",
  "token",
  "session",
  "request",
] as const;
export type ViewerRowKind = (typeof VIEWER_ROW_KINDS)[number];

/** Rows of one read, so that a Hub with many answers requests in between. */
const PAGE_ROWS = 500;

type Body = Readonly<Record<string, unknown>>;
type Check = (value: unknown) => boolean;

const text: Check = (value) => typeof value === "string";
const whole: Check = (value) => Number.isSafeInteger(value);
const listOf =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const texts = listOf(text);
const oneOf =
  (...allowed: readonly unknown[]): Check =>
  (value) =>
    allowed.includes(value);
const maybe =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);

const either =
  (one: Check, other: Check): Check =>
  (value) =>
    one(value) || other(value);
const shaped =
  (fields: Readonly<Record<string, Check>>): Check =>
  (value) =>
    typeof value === "object" &&
    value !== null &&
    Object.entries(fields).every(([field, check]) =>
      check((value as Body)[field]),
    );

/** The fields that a reader of each kind relies on. */
const FIELDS: Readonly<Record<Exclude<ViewerRowKind, "request">, Check>> = {
  grant: shaped({
    version: oneOf(1),
    status: oneOf("active", "revoked"),
    principalId: text,
    principalKind: oneOf("human", "service"),
    repositories: texts,
    capabilities: texts,
    fleetScope: text,
    expiresAtMs: whole,
    grantRevision: whole,
    signInEndsAtMs: maybe(whole),
  }),
  profile: shaped({
    version: oneOf(1),
    email: maybe(text),
    displayName: maybe(text),
  }),
  "group-mapping": shaped({
    version: oneOf(1),
    digest: text,
    grants: listOf(
      shaped({
        group: text,
        repositories: either(oneOf("all"), texts),
        capabilities: texts,
        fleetScope: oneOf("none", "all"),
      }),
    ),
    source: maybe(shaped({ issuer: text, groupClaim: text })),
  }),
  token: shaped({
    tokenClass: text,
    label: text,
    repositories: texts,
    capabilities: texts,
    createdAtMs: whole,
    renewedUntilMs: whole,
    grantRevision: whole,
    requestKey: text,
    sessionHash: maybe(text),
    rotation: maybe(
      shaped({
        successorId: text,
        grantRevision: whole,
        graceEndsAtMs: whole,
      }),
    ),
  }),
  session: shaped({ signedInAtMs: whole, groups: maybe(texts) }),
};

const reads = (kind: keyof typeof FIELDS, stored: string): boolean =>
  FIELDS[kind](parseStoredJson(stored));

function decodes(row: StoredControl): boolean {
  try {
    decodeRequest(row, 0);
    return true;
  } catch (error) {
    if (error instanceof HubStorageError) return false;
    throw error;
  }
}

interface CheckedRow {
  readonly id: string;
  readonly kind: ViewerRowKind;
  readonly intact: boolean;
}
type ReadPage = (after: string) => readonly CheckedRow[];

/** The newest event of each person, which is the only one that is read. */
const events =
  (db: Queries, family: string, kind: keyof typeof FIELDS): ReadPage =>
  (after) =>
    db
      .all<{ id: string; body: string }>(
        sql`SELECT entity AS id,body FROM event_record AS e
          WHERE p='directory' AND family=${family} AND entity>${after}
            AND revision=(SELECT max(revision) FROM event_record
              WHERE p='directory' AND family=${family} AND entity=e.entity)
          ORDER BY entity LIMIT ${PAGE_ROWS}`,
      )
      .map(({ id, body }) => ({ id, kind, intact: reads(kind, body) }));

const credentials =
  (db: Queries): ReadPage =>
  (after) =>
    db
      .all<{ id: string; kind: string; body: string }>(
        sql`SELECT credential_id AS id,kind,scope_body AS body FROM credential
          WHERE p='directory' AND credential_id>${after}
            AND kind IN ('viewer-token','viewer-session')
          ORDER BY credential_id LIMIT ${PAGE_ROWS}`,
      )
      .map(({ id, kind: stored, body }) => {
        const kind = stored === "viewer-token" ? "token" : "session";
        return { id, kind, intact: reads(kind, body) };
      });

const requests =
  (db: Queries): ReadPage =>
  (after) =>
    db
      .all<StoredControl>(
        sql`SELECT request_id,target,action,revision,disposition,arguments
          FROM control_request WHERE p='work' AND request_id>${after} AND actor<>'hub'
          ORDER BY request_id LIMIT ${PAGE_ROWS}`,
      )
      .map((row) => ({
        id: row.request_id,
        kind: "request",
        intact: decodes(row),
      }));

export function viewerRowReads(read: Queries) {
  return {
    /** Check every stored row about viewers, a page at a time, and give the
     * number of damaged ones by kind. `turn` runs before each page. */
    async damagedViewerRows(
      turn: () => Promise<void>,
    ): Promise<ReadonlyMap<ViewerRowKind, number>> {
      const damaged = new Map<ViewerRowKind, number>();
      for (const readPage of [
        events(read, "viewer", "grant"),
        events(read, "viewer-profile", "profile"),
        events(read, "group-grants", "group-mapping"),
        credentials(read),
        requests(read),
      ]) {
        let after: string | undefined = "";
        while (after !== undefined) {
          await turn();
          const from: string = after;
          const rows = readQuery(() => readPage(from));
          for (const { kind, intact } of rows)
            if (!intact) damaged.set(kind, (damaged.get(kind) ?? 0) + 1);
          after = rows.length === PAGE_ROWS ? rows.at(-1)?.id : undefined;
        }
      }
      return damaged;
    },
  };
}
