// Scope: what the directory keeps about viewers: each viewer's grant, the
// scoped tokens of its CLI and MCP clients, and its browser sessions
// (OP-ID-09, OP-ID-13). Only hashes of the secrets are stored. A grant reaches
// the work partition like a host's, so a request prepared under an earlier
// revision is refused there.
import { sql } from "drizzle-orm/sql";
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

/** A viewer's grant, as its latest `viewer` event holds it. */
export interface StoredViewer extends Omit<LiveViewerGrant, "scopeDigest"> {
  readonly version: 1;
  readonly status: "active" | "revoked";
}

export type ViewerTerms = Omit<
  StoredViewer,
  "version" | "status" | "grantRevision"
>;

export interface StoredSession {
  readonly sessionHash: string;
  readonly principalId: string;
  readonly signedInAtMs: number;
  readonly expiresAtMs: number;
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
  | "rotation"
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

function writeViewer(
  tx: Queries,
  terms: ViewerTerms & Pick<StoredViewer, "status">,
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
    expiresAtMs: record.expiresAtMs,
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
  const { requestKey: _key, ...body } = parseStoredJson(
    row.scope_body,
  ) as TokenBody;
  return {
    ...body,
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
    viewer.expiresAtMs > nowMs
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
  const { signedInAtMs } = parseStoredJson(row.scope_body) as Pick<
    StoredSession,
    "signedInAtMs"
  >;
  return {
    sessionHash,
    principalId: row.subject,
    signedInAtMs,
    expiresAtMs: storedInteger(row.expires_ms, "credential.expires_ms"),
  };
}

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
  return (
    !capabilities.includes("work.merge") ||
    (principalKind === "human" &&
      (forgeLogin !== undefined || forgeLogins !== undefined) &&
      terms.repositories.every(
        (repoId) => forgeLoginFor(terms, repoId) !== undefined,
      ))
  );
}

function grantOperations(mutate: RecoveryMutation, clock: () => number) {
  return {
    /** Grant a viewer exactly these terms. The prior revision ends with it. */
    grantViewer(terms: ViewerTerms, actor: string) {
      return mutate("directory", [], (tx) => {
        if (!validViewerTerms(terms)) return refuse("outside-scope");
        return {
          ...changed,
          viewer: writeViewer(
            tx,
            { ...terms, status: "active" },
            actor,
            clock(),
          ),
        };
      });
    },

    /** End a viewer's grant with its tokens and sessions. The caller may report
     * it only after every partition applied the new revision. */
    revokeViewer(principalId: string, actor: string) {
      return mutate("directory", [], (tx) => {
        const viewer = readViewer(tx, principalId);
        if (!viewer) return refuse("not-found");
        if (viewer.status === "revoked") return { ...unchanged, viewer };
        const nowMs = clock();
        const {
          version: _version,
          grantRevision: _revision,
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

    /** End a token, and those it replaced that still have their grace. */
    revokeToken(
      principalId: string,
      tokenId: string,
      revokedAtMs: number,
      proof?: ViewerProof,
    ) {
      return mutate("directory", [], (tx) => {
        const ended = endedProof(tx, principalId, proof, clock());
        if (ended) return ended;
        tx.run(sql`WITH RECURSIVE ended(id) AS (
            VALUES(${tokenId})
            UNION SELECT predecessor FROM credential JOIN ended ON credential_id=id
              WHERE p='directory' AND predecessor IS NOT NULL)
          UPDATE credential SET revoked_ms=${revokedAtMs} WHERE p='directory' AND credential_id IN (SELECT id FROM ended)
            AND subject=${principalId} AND kind='viewer-token' AND revoked_ms IS NULL
            AND (credential_id=${tokenId} OR ${isLive(clock())})`);
        return changed;
      });
    },
  };
}

function sessionDecisions(mutate: RecoveryMutation, clock: () => number) {
  return {
    /** Store the session of a person whose sign-in was verified. */
    admitSession(session: StoredSession, sessionId: string) {
      return mutate("directory", [], (tx) => {
        const nowMs = clock();
        if (quarantined(tx, nowMs)) return refuse("quarantine-active");
        const { principalId } = session;
        const viewer = readViewer(tx, principalId);
        if (
          viewer?.principalKind !== "human" ||
          !holdsGrant(tx, principalId, viewer.grantRevision, nowMs)
        )
          return refuse("grant-unavailable");
        const body = canonicalJson({ signedInAtMs: session.signedInAtMs });
        tx.run(sql`INSERT INTO credential(p,credential_id,subject,secret_hash,kind,scope_body,expires_ms)
          VALUES ('directory',${sessionId},${principalId},${session.sessionHash},'viewer-session',${body},${session.expiresAtMs})`);
        return changed;
      });
    },

    /** End this session of the viewer, or while it is open all of them. */
    endSessions(principalId: string, sessionHash: string, all = false) {
      return mutate("directory", [], (tx) => {
        if (all && !openSession(tx, sessionHash, clock()))
          return refuse("credential-revoked");
        const open =
          tx.all(sql`UPDATE credential SET revoked_ms=${clock()} WHERE p='directory'
          AND subject=${principalId} AND kind='viewer-session' AND revoked_ms IS NULL
          AND (${all} OR secret_hash=${sessionHash}) RETURNING credential_id`);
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
    tokenDecisions(mutate, clock),
    Object.assign(sessionDecisions(mutate, clock), viewerReads(read, clock)),
  );
}
