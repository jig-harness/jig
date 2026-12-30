// Scope: what the directory keeps about viewers: each viewer's grant, the
// scoped tokens of its CLI and MCP clients, and its browser sessions
// (OP-ID-09, OP-ID-13). Only hashes of the secrets are stored. A grant reaches
// the work partition like a host's, so a request prepared under an earlier
// revision is refused there.
import { type SQL, sql } from "drizzle-orm/sql";
import { configuresTeams } from "../core/viewer/access.ts";
import {
  forgeLoginFor,
  isWorkIdentities,
  type LiveViewerGrant,
  repositoryOwner,
  type ViewerProof,
  type ViewerTokenRecord,
  WORK_ACCOUNTS_MAX,
  workAccountsOf,
} from "../core/viewer/ports.ts";
import {
  type GroupGrant,
  type GroupMapping,
  narrows,
} from "../core/viewer/group-access.ts";
import { storedAgentTerms } from "../core/viewer/topic-reach.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { directoryGrant } from "./directory.ts";
import {
  insertEvent,
  latestEvent,
  latestEvents,
  nextGrantRevision,
} from "./enrollment-records.ts";
import { canonicalJson, parseStoredJson, quarantined } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { readTeams } from "./team-records.ts";
import { viewerRowReads } from "./viewer-rows.ts";

/** A viewer's record, as its latest `viewer` event holds it: the person's own
 * terms with their end date, and whether the person is revoked. The record of a
 * person whom only a group admits has no capabilities. */
export interface StoredViewer
  extends Omit<LiveViewerGrant, "scopeDigest" | "parts"> {
  readonly version: 1;
  readonly status: "active" | "revoked";
  /** The end of the newest session that a group admitted. The record lasts at
   * least until then, and the person's own terms no longer than they say. */
  readonly signInEndsAtMs?: number;
}

export type ViewerTerms = Omit<
  StoredViewer,
  "version" | "status" | "grantRevision" | "signInEndsAtMs" | "unchangedSince"
>;

/** Whether the record holds terms of its own, given by `allow`. */
export const hasTerms = ({
  capabilities,
}: Pick<StoredViewer, "capabilities">) => capabilities.length > 0;

/** When the record itself ends, apart from the person's own terms. */
const recordEnd = ({
  expiresAtMs,
  signInEndsAtMs = 0,
}: Pick<StoredViewer, "expiresAtMs" | "signInEndsAtMs">) =>
  Math.max(expiresAtMs, signInEndsAtMs);

/** What the provider said of a person at the last sign-in. It is shown beside
 * the name and decides nothing. */
export interface ViewerProfile {
  readonly email?: string;
  readonly displayName?: string;
}
type StoredProfile = ViewerProfile & { readonly version: 1 };

/** What one sign-in verified, for the decision that admits its session. */
interface VerifiedSignIn {
  /** Whether the running mapping gives the session's groups anything. */
  readonly groupAccess: boolean;
  readonly profile: ViewerProfile;
}

export interface StoredSession {
  readonly sessionHash: string;
  readonly principalId: string;
  readonly signedInAtMs: number;
  readonly expiresAtMs: number;
  /** The groups the provider verified at this sign-in. */
  readonly groups?: readonly string[];
}

type TokenBody = Pick<
  ViewerTokenRecord,
  | "tokenClass"
  | "label"
  | "repositories"
  | "capabilities"
  | "createdAtMs"
  | "renewedUntilMs"
  | "grantRevision"
  | "sessionHash"
  | "rotation"
  | "forAgent"
> & { readonly requestKey: string };

/** A host's grants are stored under its ID, so viewers get a name of their own. */
export const viewerSubject = (principalId: string) =>
  `viewer:${identifier(principalId)}`;

export function viewerScopeDigest(
  grant: Pick<
    StoredViewer,
    "principalKind" | "capabilities" | "repositories" | "fleetScope"
  >,
): string {
  const { principalKind, capabilities, repositories, fleetScope } = grant;
  return digestBytes(
    new TextEncoder().encode(
      canonicalJson({ principalKind, capabilities, repositories, fleetScope }),
    ),
  );
}

export const readViewer = (tx: Queries, principalId: string) =>
  latestEvent<StoredViewer>(tx, "viewer", principalId)?.record;

export const readViewerGrants = (db: Queries) =>
  latestEvents<StoredViewer>(db, "viewer");

const readViewerProfile = (db: Queries, principalId: string) =>
  latestEvent<StoredProfile>(db, "viewer-profile", principalId)?.record;

function writeProfile(
  tx: Queries,
  principalId: string,
  profile: ViewerProfile,
  nowMs: number,
) {
  const body: StoredProfile = { version: 1, ...profile };
  const prior = latestEvent<StoredProfile>(tx, "viewer-profile", principalId);
  if (prior && canonicalJson(prior.record) === canonicalJson(body)) return;
  insertEvent(
    tx,
    "viewer-profile",
    principalId,
    (prior?.revision ?? 0) + 1,
    principalId,
    nowMs,
    body,
  );
}

/** The end of the newest open session that carries groups. */
function lastGroupSessionEnd(tx: Queries, principalId: string, nowMs: number) {
  const row = first<{ ends: bigint | null }>(
    tx,
    sql`SELECT max(expires_ms) AS ends FROM credential WHERE p='directory' AND subject=${principalId}
      AND kind='viewer-session' AND revoked_ms IS NULL AND expires_ms>${nowMs}
      AND json_extract(scope_body,'$.groups') IS NOT NULL`,
  );
  return row?.ends == null
    ? {}
    : { signInEndsAtMs: storedInteger(row.ends, "credential.expires_ms") };
}

function writeViewer(
  tx: Queries,
  terms: Omit<StoredViewer, "version" | "grantRevision">,
  actor: string,
  nowMs: number,
): StoredViewer {
  const { principalId, repositories, capabilities } = terms;
  const subject = viewerSubject(principalId);
  const grantRevision = nextGrantRevision(tx, subject);
  const record: StoredViewer = { version: 1, ...terms, grantRevision };
  const recorded = directoryGrant({
    subject,
    revision: grantRevision,
    incarnation: null,
    enabled: record.status === "active",
    expiresAtMs: recordEnd(record),
    scopeDigest: viewerScopeDigest(record),
    scope: [
      ...repositories.map((repository) => `repository:${repository}`),
      ...capabilities.map((capability) => `capability:${capability}`),
    ],
    destinations: ["work"],
    actor,
    recordedAtMs: nowMs,
  }).decide(tx);
  if (!recorded.ok)
    throw new HubStorageError(
      "invalid-database",
      "the Hub viewer and its grant disagree",
    );
  insertEvent(
    tx,
    "viewer",
    principalId,
    grantRevision,
    record.principalKind,
    nowMs,
    record,
  );
  return record;
}

interface TokenRow {
  credential_id: string;
  subject: string;
  secret_hash: string;
  predecessor: string | null;
  correlation: string | null;
  scope_body: string;
  expires_ms: bigint;
  revoked_ms: bigint | null;
}

const TOKEN_COLUMNS = sql`credential_id,subject,secret_hash,predecessor,correlation,scope_body,expires_ms,revoked_ms`;

function readToken(row: TokenRow): ViewerTokenRecord {
  const {
    requestKey: _key,
    forAgent: stored,
    ...body
  } = parseStoredJson(row.scope_body) as TokenBody;
  const forAgent = storedAgentTerms(stored);
  return {
    ...body,
    ...(forAgent ? { forAgent } : {}),
    tokenId: row.credential_id,
    principalId: row.subject,
    secretHash: row.secret_hash,
    expiresAtMs: storedInteger(row.expires_ms, "credential.expires_ms"),
    revokedAtMs:
      row.revoked_ms === null
        ? null
        : storedInteger(row.revoked_ms, "credential.revoked_ms"),
    ...(row.predecessor === null ? {} : { predecessorId: row.predecessor }),
    ...(row.correlation === null
      ? {}
      : { clientCorrelationId: row.correlation }),
  };
}

function insertToken(
  tx: Queries,
  record: ViewerTokenRecord,
  requestKey: string,
) {
  const { tokenId, principalId, secretHash, expiresAtMs } = record;
  const body: TokenBody = {
    tokenClass: record.tokenClass,
    label: record.label,
    repositories: record.repositories,
    capabilities: record.capabilities,
    createdAtMs: record.createdAtMs,
    renewedUntilMs: record.renewedUntilMs,
    grantRevision: record.grantRevision,
    ...(record.sessionHash ? { sessionHash: record.sessionHash } : {}),
    ...(record.forAgent ? { forAgent: record.forAgent } : {}),
    requestKey,
  };
  tx.run(sql`INSERT INTO credential(p,credential_id,subject,secret_hash,kind,predecessor,correlation,scope_body,expires_ms)
    VALUES ('directory',${tokenId},${principalId},${secretHash},'viewer-token',${record.predecessorId ?? null},
      ${record.clientCorrelationId ?? null},${canonicalJson(body)},${expiresAtMs})`);
}

/** Note on a token what replaced it. A token revoked meanwhile gets none. */
/** A token still admits requests: not revoked, within its time, and within the
 * grace that a refresh left it. */
const isLive = (nowMs: number) =>
  sql`revoked_ms IS NULL AND expires_ms>${nowMs}
    AND ifnull(json_extract(scope_body,'$.rotation.graceEndsAtMs'),expires_ms)>${nowMs}`;

function recordRotation(
  tx: Queries,
  prior: ViewerTokenRecord,
  nowMs: number,
): boolean {
  const rotation = canonicalJson(prior.rotation);
  // The empty prefix keeps the JSON subtype out of the row capture.
  return (
    tx.all(sql`UPDATE credential SET scope_body='' || json_set(scope_body,'$.rotation',json(${rotation}))
      WHERE p='directory' AND credential_id=${prior.tokenId} AND kind='viewer-token'
        AND ${isLive(nowMs)} RETURNING credential_id`).length === 1
  );
}

/** What a refresh noted on a token, or nothing where the row holds no such note.
 * A damaged row makes no statement fail. PostgreSQL refuses the escaped zero
 * character, which SQLite reads. */
const noted = (field: string, type: string, value: SQL) =>
  sql`CASE WHEN json_valid(scope_body) AND instr(scope_body,'\\u0000')=0 THEN
    CASE WHEN json_type(scope_body,${field})=${type} THEN ${value} END END`;
const notedSuccessor = noted(
  "$.rotation.successorId",
  "text",
  sql`CAST(json_extract(scope_body,'$.rotation.successorId') AS TEXT)`,
);
const notedGrace = noted(
  "$.rotation.graceEndsAtMs",
  "integer",
  sql`json_extract(scope_body,'$.rotation.graceEndsAtMs')`,
);

/** Whether the row of a token is whole and notes no refresh. */
function neverRefreshed(tx: Queries, tokenId: string): boolean {
  const row = first<{ body: string }>(
    tx,
    sql`SELECT scope_body AS body FROM credential WHERE p='directory' AND credential_id=${tokenId}`,
  );
  const stored = parseStoredJson(row?.body) as Partial<TokenBody> | null;
  return typeof stored?.requestKey === "string" && !stored.rotation;
}

/** This token and those that refreshes made from it. Each notes its successor.
 * Only where a damaged row breaks the chain are all tokens of the person looked
 * through. */
function withSuccessors(
  tx: Queries,
  principalId: string,
  tokenId: string,
): Set<string> {
  const ofPerson = sql`p='directory' AND subject=${principalId} AND kind='viewer-token'`;
  // A lookup in a subquery, because PostgreSQL may read the whole table for
  // each step of a join.
  const chain = tx.all<{ id: string | null; prior: string | null }>(
    sql`WITH RECURSIVE newer(id,prior) AS (
        SELECT credential_id,predecessor FROM credential WHERE credential_id=${tokenId} AND ${ofPerson}
        UNION SELECT (SELECT credential_id FROM credential WHERE ${ofPerson} AND predecessor=newer.id
            AND credential_id=(SELECT ${notedSuccessor} FROM credential WHERE p='directory' AND credential_id=newer.id)),
          newer.id FROM newer WHERE newer.id IS NOT NULL)
      SELECT id,prior FROM newer`,
  );
  const found = new Set(chain.flatMap(({ id }) => id ?? []));
  // The walk ended at the token that no successor was found for.
  const last = chain.find(({ id }) => id === null)?.prior;
  if (last && !neverRefreshed(tx, last)) {
    const successors = Map.groupBy(
      tx.all<{ id: string; prior: string }>(
        sql`SELECT credential_id AS id,predecessor AS prior FROM credential WHERE ${ofPerson} AND predecessor IS NOT NULL`,
      ),
      ({ prior }) => prior,
    );
    // A set also visits what is added on the way.
    for (const prior of found)
      for (const { id } of successors.get(prior) ?? []) found.add(id);
  }
  return found;
}

/** The tokens that this one replaced, directly or through others. */
const predecessorsOf = (tx: Queries, tokenId: string): readonly string[] =>
  tx
    .all<{ id: string }>(
      sql`WITH RECURSIVE older(id) AS (
          VALUES(${tokenId})
          UNION SELECT (SELECT predecessor FROM credential WHERE p='directory' AND credential_id=older.id)
            FROM older WHERE older.id IS NOT NULL)
        SELECT id FROM older WHERE id IS NOT NULL`,
    )
    .map(({ id }) => id);

/** End every token and session the viewer holds. */
function endCredentials(tx: Queries, principalId: string, nowMs: number) {
  tx.run(sql`UPDATE credential SET revoked_ms=${nowMs} WHERE p='directory' AND subject=${principalId}
    AND kind IN ('viewer-token','viewer-session') AND revoked_ms IS NULL`);
}

/** The viewer's grant, if it is still the one a decision was made under. */
function holdsGrant(
  tx: Queries,
  principalId: string,
  grantRevision: number,
  nowMs: number,
): boolean {
  const viewer = readViewer(tx, principalId);
  return (
    viewer?.status === "active" &&
    viewer.grantRevision === grantRevision &&
    recordEnd(viewer) > nowMs
  );
}

function liveToken(tx: Queries, tokenHash: string, nowMs: number): boolean {
  return !!first(
    tx,
    sql`SELECT 1 FROM credential WHERE p='directory' AND kind='viewer-token'
      AND secret_hash=${tokenHash} AND ${isLive(nowMs)}`,
  );
}

function openSession(
  tx: Queries,
  sessionHash: string,
  nowMs: number,
): StoredSession | undefined {
  const row = first<TokenRow>(
    tx,
    sql`SELECT ${TOKEN_COLUMNS} FROM credential WHERE p='directory' AND kind='viewer-session'
      AND secret_hash=${sessionHash} AND revoked_ms IS NULL AND expires_ms>${nowMs}`,
  );
  if (!row) return undefined;
  const { signedInAtMs, groups } = parseStoredJson(row.scope_body) as Pick<
    StoredSession,
    "signedInAtMs" | "groups"
  >;
  return {
    sessionHash,
    principalId: row.subject,
    signedInAtMs,
    expiresAtMs: storedInteger(row.expires_ms, "credential.expires_ms"),
    ...(groups ? { groups } : {}),
  };
}

/** Whether this session of the person is still open. */
export const sessionOpen = (
  tx: Queries,
  principalId: string,
  sessionHash: string,
  nowMs: number,
): boolean => openSession(tx, sessionHash, nowMs)?.principalId === principalId;

/** Why a request that was admitted on this proof no longer counts. */
function endedProof(
  tx: Queries,
  principalId: string,
  proof: ViewerProof | undefined,
  nowMs: number,
) {
  if (!proof) return undefined;
  const { grantRevision, sessionHash, tokenHash } = proof;
  if (!holdsGrant(tx, principalId, grantRevision, nowMs))
    return refuse("grant-unavailable");
  if (
    (sessionHash && !openSession(tx, sessionHash, nowMs)) ||
    (tokenHash && !liveToken(tx, tokenHash, nowMs))
  )
    return refuse("credential-revoked");
  return undefined;
}

// A GitHub user login is a label, never the identity used to sign in.
const FORGE_LOGIN = /^[a-z0-9](?:-?[a-z0-9]){0,38}$/i;

const isLogin = (value: unknown) =>
  typeof value === "string" && value.length <= 39 && FORGE_LOGIN.test(value);

function validViewerTerms(terms: ViewerTerms) {
  const { forgeLogin, forgeLogins, principalKind, capabilities } = terms;
  const owners = new Set(terms.repositories.map(repositoryOwner));
  if (
    terms.workIdentities !== undefined &&
    (principalKind !== "human" ||
      !isWorkIdentities(terms.workIdentities) ||
      workAccountsOf(terms).length > WORK_ACCOUNTS_MAX)
  )
    return false;
  if (forgeLogin !== undefined && (forgeLogins || !isLogin(forgeLogin)))
    return false;
  if (
    forgeLogins &&
    !Object.entries(forgeLogins).every(
      ([owner, login]) => owners.has(owner) && isLogin(login),
    )
  )
    return false;
  if (capabilities.includes("teams.configure") && !configuresTeams(terms))
    return false;
  return (
    !capabilities.includes("work.merge") ||
    (principalKind === "human" &&
      (forgeLogin !== undefined || forgeLogins !== undefined) &&
      terms.repositories.every(
        (repoId) => forgeLoginFor(terms, repoId) !== undefined,
      ))
  );
}

/** A record without terms, for a person the provider names. */
const withoutTerms = (principalId: string, expiresAtMs: number) => ({
  principalId,
  principalKind: "human" as const,
  repositories: [],
  capabilities: [],
  fleetScope: "none" as const,
  expiresAtMs,
});

const strangerRecord = (
  principalId: string,
  nowMs: number,
): StoredViewer | undefined =>
  principalId.startsWith("oidc:")
    ? {
        ...withoutTerms(principalId, nowMs),
        version: 1,
        status: "active",
        grantRevision: 0,
      }
    : undefined;

/** The same grant under a new revision, with another end of its record. */
function moveRecord(
  tx: Queries,
  viewer: StoredViewer,
  moved: Pick<StoredViewer, "signInEndsAtMs" | "unchangedSince">,
  actor: string,
  nowMs: number,
) {
  const {
    version: _version,
    grantRevision: _revision,
    unchangedSince: _since,
    ...terms
  } = viewer;
  const end = moved.signInEndsAtMs;
  return writeViewer(
    tx,
    {
      ...terms,
      ...moved,
      ...(end !== undefined && !hasTerms(viewer) ? { expiresAtMs: end } : {}),
    },
    actor,
    nowMs,
  );
}

/** Let a group's session begin: make the person's record on the first one, and
 * else move its end when the session outlasts it. */
function admitGroupSession(
  tx: Queries,
  viewer: StoredViewer | undefined,
  { principalId, expiresAtMs }: StoredSession,
  nowMs: number,
) {
  if (!viewer) {
    writeViewer(
      tx,
      {
        ...withoutTerms(principalId, expiresAtMs),
        signInEndsAtMs: expiresAtMs,
        status: "active",
      },
      SIGN_IN,
      nowMs,
    );
    return;
  }
  if (recordEnd(viewer) >= expiresAtMs) return;
  const { unchangedSince: since = viewer.grantRevision } = viewer;
  moveRecord(
    tx,
    viewer,
    { signInEndsAtMs: expiresAtMs, unchangedSince: since },
    SIGN_IN,
    nowMs,
  );
}

const SIGN_IN = "sign-in";
const SETTINGS = "settings";

export interface StoredMapping {
  readonly version: 1;
  readonly digest: string;
  readonly grants: readonly GroupGrant[];
  /** Where the groups of the open sessions came from. A Hub that runs without
   * a provider keeps the last one. */
  readonly source?: GroupSource;
}

/** The issuer and the claim that say what a person's groups are. */
interface GroupSource {
  readonly issuer: string;
  readonly groupClaim: string;
}

/** End every open session that the company's provider opened, and the tokens made
 * in them. A token that an administrator made on the server stays. One that
 * cannot be read ends too: nothing says any more who made it, and it must not
 * stop the start. Returns whether any was open. */
function endProviderSessions(tx: Queries, nowMs: number) {
  const ended = tx.all(sql`UPDATE credential SET revoked_ms=${nowMs}
    WHERE p='directory' AND subject LIKE 'oidc:%' AND revoked_ms IS NULL
      AND (kind='viewer-session' OR (kind='viewer-token'
        AND (NOT json_valid(scope_body) OR CASE WHEN json_valid(scope_body)
          THEN json_extract(scope_body,'$.sessionHash') END IS NOT NULL)))
    RETURNING credential_id`);
  return ended.length > 0;
}

/** The people with an open session whose groups give less now. */
function narrowedPeople(
  tx: Queries,
  before: GroupMapping,
  after: GroupMapping,
  nowMs: number,
): ReadonlySet<string> {
  const open = tx.all<{ subject: string; scope_body: string }>(
    sql`SELECT subject,scope_body FROM credential WHERE p='directory' AND kind='viewer-session'
      AND revoked_ms IS NULL AND expires_ms>${nowMs}
      AND json_extract(scope_body,'$.groups') IS NOT NULL ORDER BY subject`,
  );
  return new Set(
    open.flatMap(({ subject, scope_body }) => {
      const { groups = [] } = parseStoredJson(scope_body) as StoredSession;
      return narrows(before, after, groups) ? [subject] : [];
    }),
  );
}

/** Raise the revision of every person whose groups give less now, so that
 * nothing prepared under the wider mapping is admitted. The caller carries the
 * revisions to every partition before it says that the change was made. */
export function renewNarrowed(
  tx: Queries,
  before: GroupMapping,
  after: GroupMapping,
  actor: string,
  nowMs: number,
): readonly string[] {
  return [...narrowedPeople(tx, before, after, nowMs)].filter((person) => {
    const viewer = readViewer(tx, person);
    if (viewer?.status !== "active") return false;
    moveRecord(tx, viewer, {}, actor, nowMs);
    return true;
  });
}

function grantOperations(mutate: RecoveryMutation, clock: () => number) {
  return {
    /** Grant a viewer exactly these terms. The prior revision ends with it, and
     * so does a revocation. Terms without a capability only lift one. The record
     * lasts as long as the sessions that a group admitted. */
    grantViewer(terms: ViewerTerms, actor: string) {
      return mutate("directory", [], (tx) => {
        if (!validViewerTerms(terms)) return refuse("outside-scope");
        const nowMs = clock();
        const session = lastGroupSessionEnd(tx, terms.principalId, nowMs);
        return {
          ...changed,
          viewer: writeViewer(
            tx,
            { ...terms, ...session, status: "active" },
            actor,
            nowMs,
          ),
        };
      });
    },

    /** End a viewer's grant with its tokens and sessions. The caller may report
     * it only after every partition applied the new revision. A person whom the
     * provider names is marked revoked before any record of them exists, so the
     * first sign-in is refused too. */
    revokeViewer(principalId: string, actor: string) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        const viewer =
          readViewer(tx, principalId) ?? strangerRecord(principalId, nowMs);
        if (!viewer) return refuse("not-found");
        if (viewer.status === "revoked") return { ...unchanged, viewer };
        const {
          version: _version,
          grantRevision: _revision,
          signInEndsAtMs: _signIn,
          unchangedSince: _since,
          ...terms
        } = viewer;
        endCredentials(tx, principalId, nowMs);
        return {
          ...changed,
          viewer: writeViewer(
            tx,
            { ...terms, status: "revoked" },
            actor,
            nowMs,
          ),
        };
      });
    },
  };
}

function mappingDecisions(mutate: RecoveryMutation, clock: () => number) {
  return {
    /** Keep the group mapping this Hub starts with. A change of it raises the
     * revision of every person it narrows, so nothing prepared under the wider
     * one is admitted. The caller carries the revisions before it serves. A
     * change of where the groups come from ends the provider's sessions, whose
     * groups the mapping no longer speaks of, and the tokens made in them. So
     * does a start without a provider: its return opens none again. */
    adoptGroupGrants(grants: readonly GroupGrant[], asked?: GroupSource) {
      const sorted = [...grants].sort((a, b) => (a.group < b.group ? -1 : 1));
      const digest = digestBytes(
        new TextEncoder().encode(canonicalJson(sorted)),
      );
      return mutate("directory", [], (tx) => {
        const prior = readMapping(tx);
        const held = prior?.record.source;
        const source = asked && {
          issuer: asked.issuer,
          groupClaim: asked.groupClaim,
        };
        const moved =
          !!source && (!held || canonicalJson(source) !== canonicalJson(held));
        const nowMs = clock();
        if (!moved && (prior?.record.digest ?? EMPTY_MAPPING) === digest)
          return !source && endProviderSessions(tx, nowMs)
            ? changed
            : unchanged;
        const from = source ?? held;
        const revision = (prior?.revision ?? 0) + 1;
        const body: StoredMapping = {
          version: 1,
          digest,
          grants: sorted,
          ...(from ? { source: from } : {}),
        };
        insertEvent(
          tx,
          "group-grants",
          MAPPING,
          revision,
          MAPPING,
          nowMs,
          body,
        );
        const teams = readTeams(tx);
        const before = { grants: prior?.record.grants ?? [], teams };
        const after = { grants: sorted, teams };
        renewNarrowed(tx, before, after, SETTINGS, nowMs);
        if (moved || !source) endProviderSessions(tx, nowMs);
        return changed;
      });
    },
  };
}
export const MAPPING = "oidc";
/** The mapping that this Hub started with last. */
export const readMapping = (tx: Queries) =>
  latestEvent<StoredMapping>(tx, "group-grants", MAPPING);
const EMPTY_MAPPING = digestBytes(new TextEncoder().encode(canonicalJson([])));

function tokenDecisions(mutate: RecoveryMutation, clock: () => number) {
  return {
    /** Store a new token, and end its predecessor's use after the grace it
     * carries. The caller decided both under `record.grantRevision`. */
    admitToken(
      record: ViewerTokenRecord,
      requestKey: string,
      {
        prior,
        proof,
      }: {
        readonly prior?: ViewerTokenRecord;
        readonly proof?: ViewerProof | undefined;
      } = {},
    ) {
      return mutate("directory", [], (tx) => {
        const { principalId, grantRevision } = record;
        if (quarantined(tx, clock())) return refuse("quarantine-active");
        if (!holdsGrant(tx, principalId, grantRevision, clock()))
          return refuse("grant-unavailable");
        const ended = endedProof(tx, principalId, proof, clock());
        if (ended) return ended;
        if (prior && !recordRotation(tx, prior, clock()))
          return refuse("grant-unavailable");
        insertToken(tx, record, requestKey);
        return changed;
      });
    },

    /** End a token, those it replaced that still have their grace, and those
     * that a refresh made from it: whoever ends a token wants its holder out. */
    revokeToken(
      principalId: string,
      tokenId: string,
      revokedAtMs: number,
      proof?: ViewerProof,
    ) {
      return mutate("directory", [], (tx) => {
        const ended = endedProof(tx, principalId, proof, clock());
        if (ended) return ended;
        const nowMs = clock();
        const chain = withSuccessors(tx, principalId, tokenId);
        for (const id of predecessorsOf(tx, tokenId)) chain.add(id);
        tx.run(sql`UPDATE credential SET revoked_ms=${revokedAtMs} WHERE p='directory'
            AND credential_id IN (SELECT value FROM json_each(${JSON.stringify([...chain])}))
            AND subject=${principalId} AND kind='viewer-token' AND revoked_ms IS NULL
            AND (credential_id=${tokenId} OR (expires_ms>${nowMs} AND ifnull(${notedGrace},expires_ms)>${nowMs}))`);
        return changed;
      });
    },
  };
}

function sessionDecisions(mutate: RecoveryMutation, clock: () => number) {
  return {
    /** Store the session of a person whose sign-in was verified. A revoked
     * person gets none, whatever their groups give; anyone else needs terms of
     * their own or a mapped group. */
    admitSession(
      session: StoredSession,
      sessionId: string,
      signIn?: VerifiedSignIn,
    ) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        if (quarantined(tx, nowMs)) return refuse("quarantine-active");
        const { principalId } = session;
        const viewer = readViewer(tx, principalId);
        if (
          viewer?.status === "revoked" ||
          (viewer && viewer.principalKind !== "human")
        )
          return refuse("grant-unavailable");
        if (signIn?.groupAccess) admitGroupSession(tx, viewer, session, nowMs);
        else if (!viewer || !hasTerms(viewer) || viewer.expiresAtMs <= nowMs)
          return refuse("grant-unavailable");
        if (signIn) writeProfile(tx, principalId, signIn.profile, nowMs);
        const body = canonicalJson({
          signedInAtMs: session.signedInAtMs,
          ...(session.groups?.length ? { groups: session.groups } : {}),
        });
        tx.run(sql`INSERT INTO credential(p,credential_id,subject,secret_hash,kind,scope_body,expires_ms)
          VALUES ('directory',${sessionId},${principalId},${session.sessionHash},'viewer-session',${body},${session.expiresAtMs})`);
        return changed;
      });
    },

    /** End this session of the viewer, or while it is open all of them with the
     * tokens made from them. A token names the session that made it. */
    endSessions(principalId: string, sessionHash: string, all = false) {
      return mutate("directory", [], (tx) => {
        if (all && !openSession(tx, sessionHash, clock()))
          return refuse("credential-revoked");
        const open =
          tx.all(sql`UPDATE credential SET revoked_ms=${clock()} WHERE p='directory'
          AND subject=${principalId} AND kind='viewer-session' AND revoked_ms IS NULL
          AND (${all ? 1 : 0}=1 OR secret_hash=${sessionHash}) RETURNING credential_id`);
        if (all)
          tx.run(sql`UPDATE credential SET revoked_ms=${clock()} WHERE p='directory'
            AND subject=${principalId} AND kind='viewer-token' AND revoked_ms IS NULL
            AND json_extract(scope_body,'$.sessionHash') IS NOT NULL`);
        return open.length ? changed : unchanged;
      });
    },
  };
}

function viewerReads(read: Queries, clock: () => number) {
  const tokens = (where: ReturnType<typeof sql>) =>
    readQuery(() =>
      read
        .all<TokenRow>(
          sql`SELECT ${TOKEN_COLUMNS} FROM credential WHERE p='directory' AND kind='viewer-token' AND ${where}`,
        )
        .map(readToken),
    );
  return {
    findViewer: (principalId: string) =>
      readQuery(() => readViewer(read, principalId)),
    viewers: () => readQuery(() => readViewerGrants(read)),
    viewerProfile: (principalId: string): ViewerProfile | undefined => {
      const { version: _version, ...profile } = readQuery(
        () => readViewerProfile(read, principalId) ?? { version: 1 as const },
      );
      return profile;
    },

    /** True when the work partition, where a viewer's request acts, and the
     * directory both hold exactly this revision. */
    admitsViewer: (principalId: string, grantRevision: number) =>
      readQuery(
        () =>
          read.all(sql`SELECT p FROM access_revision WHERE p IN ('directory','work')
            AND subject=${viewerSubject(principalId)} AND grant_rev=${grantRevision}
            AND enabled=1 AND expires_ms>${clock()}`).length === 2,
      ),

    findTokenByHash: (hash: string) => tokens(sql`secret_hash=${hash}`)[0],
    findToken: (tokenId: string) => tokens(sql`credential_id=${tokenId}`)[0],
    /** The tokens that this one replaced, directly or through others. */
    replacedBy: (principalId: string, tokenId: string): readonly string[] =>
      readQuery(() =>
        read
          .all<{ id: string }>(
            sql`WITH RECURSIVE replaced(id) AS (
                SELECT predecessor FROM credential WHERE p='directory' AND kind='viewer-token'
                  AND subject=${principalId} AND credential_id=${tokenId} AND predecessor IS NOT NULL
                UNION SELECT predecessor FROM credential JOIN replaced ON credential_id=id
                  WHERE p='directory' AND kind='viewer-token' AND subject=${principalId}
                    AND predecessor IS NOT NULL)
              SELECT id FROM replaced`,
          )
          .map(({ id }) => id),
      ),
    tokensOf: (principalId: string, nowMs: number) =>
      tokens(
        sql`subject=${principalId} AND ${isLive(nowMs)} ORDER BY credential_id`,
      ),
    tokensAfter: (principalId: string, after: string, limit: number) =>
      tokens(
        sql`subject=${principalId} AND credential_id>${after} ORDER BY credential_id LIMIT ${limit}`,
      ),
    tokenKeySpent: (principalId: string, requestKey: string) =>
      tokens(
        sql`subject=${principalId} AND json_extract(scope_body,'$.requestKey')=${requestKey} LIMIT 1`,
      ).length > 0,

    findSession: (sessionHash: string) =>
      readQuery(() => openSession(read, sessionHash, clock())),
    ...viewerRowReads(read),
  };
}

export function viewerOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  const clock = () => safeInteger(now(), "Hub clock");
  return Object.assign(
    grantOperations(mutate, clock),
    Object.assign(
      mappingDecisions(mutate, clock),
      tokenDecisions(mutate, clock),
    ),
    Object.assign(sessionDecisions(mutate, clock), viewerReads(read, clock)),
  );
}
