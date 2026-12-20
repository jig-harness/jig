import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  orderedPartitions,
  type Mutate,
  type Queries,
  readHead,
  readQuery,
  refuse,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { parseStoredJson, canonicalJson } from "./records.ts";

export interface DirectoryGrant {
  readonly subject: string;
  readonly revision: number;
  readonly incarnation: string | null;
  readonly enabled: boolean;
  readonly expiresAtMs: number;
  readonly scopeDigest: string;
  readonly scope: readonly string[];
  readonly destinations: readonly string[];
  readonly actor: string;
  readonly recordedAtMs: number;
}

export interface GrantPropagation {
  readonly subject: string;
  readonly revision: number;
  readonly destination: string;
}

interface Access {
  grant_rev: bigint;
  incarnation: string | null;
  expires_ms: bigint;
  scope_digest: string;
  scope_body: string;
  enabled: bigint;
}

function readAccess(tx: Queries, p: string, subject: string) {
  return first<Access>(
    tx,
    sql`SELECT grant_rev,incarnation,expires_ms,scope_digest,scope_body,enabled
    FROM access_revision WHERE p=${p} AND subject=${subject}`,
  );
}

function setAccess(tx: Queries, p: string, subject: string, value: Access) {
  tx.run(sql`INSERT INTO access_revision(p,subject,grant_rev,incarnation,expires_ms,scope_digest,scope_body,enabled)
    VALUES (${p},${subject},${value.grant_rev},${value.incarnation},${value.expires_ms},${value.scope_digest},${value.scope_body},${value.enabled})
    ON CONFLICT(p,subject) DO UPDATE SET grant_rev=excluded.grant_rev,incarnation=excluded.incarnation,
      expires_ms=excluded.expires_ms,scope_digest=excluded.scope_digest,scope_body=excluded.scope_body,enabled=excluded.enabled`);
}

function sameAccess(a: Access, b: Access): boolean {
  return (
    a.grant_rev === b.grant_rev &&
    a.incarnation === b.incarnation &&
    a.expires_ms === b.expires_ms &&
    a.scope_digest === b.scope_digest &&
    a.scope_body === b.scope_body &&
    a.enabled === b.enabled
  );
}

function desiredAccess(
  input: DirectoryGrant,
  destinations: readonly string[],
): Access {
  if (typeof input.enabled !== "boolean")
    throw new HubStorageError("invalid-input", "invalid Hub grant state");
  return {
    grant_rev: BigInt(safeInteger(input.revision, "grant revision", 1)),
    incarnation:
      input.incarnation === null ? null : identifier(input.incarnation),
    expires_ms: BigInt(safeInteger(input.expiresAtMs, "grant expiry")),
    scope_digest: identifier(input.scopeDigest),
    scope_body: canonicalJson({
      scope: input.scope.map(identifier),
      destinations,
    }),
    enabled: input.enabled ? 1n : 0n,
  };
}

function propagation(tx: Queries, input: GrantPropagation) {
  return first<{ change_body: string; confirmed_ms: bigint | null }>(
    tx,
    sql`SELECT change_body,confirmed_ms FROM propagation
    WHERE p='directory' AND subject=${input.subject} AND revision=${input.revision} AND destination=${input.destination}`,
  );
}

function validatePropagation(input: GrantPropagation) {
  identifier(input.subject);
  identifier(input.destination);
  if (input.destination === "directory")
    throw new HubStorageError(
      "invalid-input",
      "directory cannot propagate to itself",
    );
  safeInteger(input.revision, "grant propagation revision", 1);
}

function accessSnapshot(access: Access): string {
  return canonicalJson({
    revision: storedInteger(access.grant_rev, "grant revision", 1),
    incarnation: access.incarnation,
    expiresAtMs: storedInteger(access.expires_ms, "grant expiry"),
    scopeDigest: access.scope_digest,
    scopeBody: access.scope_body,
    enabled: access.enabled === 1n,
  });
}

function decodePropagation(changeBody: string) {
  const body = parseStoredJson(changeBody);
  if (
    typeof body !== "object" ||
    body === null ||
    !("version" in body) ||
    !("enabled" in body) ||
    typeof body.enabled !== "boolean"
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored Hub grant propagation",
    );
  if (body.version === 1 && Object.keys(body).length === 2)
    return { enabled: body.enabled, snapshot: undefined };
  if (
    body.version === 2 &&
    "snapshot" in body &&
    typeof body.snapshot === "string" &&
    Object.keys(body).length === 3
  )
    return { enabled: body.enabled, snapshot: body.snapshot };
  throw new HubStorageError(
    "invalid-database",
    "invalid stored Hub grant propagation",
  );
}

function confirmPropagation(
  tx: Queries,
  input: GrantPropagation,
  confirmedAtMs: number,
) {
  const { subject, revision, destination } = input;
  const obligation = propagation(tx, input);
  if (!obligation) return refuse("grant-unavailable");
  if (obligation.confirmed_ms !== null) return unchanged;
  const local = readAccess(tx, destination, subject);
  if (local?.grant_rev !== BigInt(revision)) return refuse("grant-unavailable");
  const { enabled, snapshot } = decodePropagation(obligation.change_body);
  const expected = enabled ? 1n : 0n;
  if (local.enabled !== expected) return refuse("grant-unavailable");
  if (snapshot === undefined) {
    const grant = readAccess(tx, "directory", subject);
    if (!grant || !sameAccess(local, { ...grant, enabled: expected }))
      return refuse("grant-unavailable");
  } else if (snapshot !== accessSnapshot(local)) {
    return refuse("grant-unavailable");
  }
  tx.run(sql`UPDATE propagation SET confirmed_ms=${confirmedAtMs}
    WHERE p='directory' AND subject=${subject} AND destination=${destination}
      AND revision<=${revision} AND confirmed_ms IS NULL`);
  return changed;
}

/** Every partition this or the prior revision reaches. */
function affectedPartitions(
  tx: Queries,
  subject: string,
  prior: Access | undefined,
  destinations: readonly string[],
) {
  const old = prior
    ? tx.all<{
        destination: string;
      }>(sql`SELECT destination FROM propagation
          WHERE p='directory' AND subject=${subject} AND revision=${prior.grant_rev}`)
    : [];
  return orderedPartitions([
    ...destinations,
    ...old.map((row) => storedIdentifier(row.destination)),
  ]);
}

/** Check a grant and return the decision that records it with one propagation
 * obligation for every partition this or the prior revision reaches. */
export function directoryGrant(input: DirectoryGrant) {
  const subject = identifier(input.subject);
  const actor = identifier(input.actor);
  safeInteger(input.recordedAtMs, "grant recorded time");
  const destinations = orderedPartitions(input.destinations);
  if (destinations.includes("directory"))
    throw new HubStorageError(
      "invalid-input",
      "directory cannot propagate to itself",
    );
  const access = desiredAccess(input, destinations);
  function decide(tx: Queries) {
    const prior = readAccess(tx, "directory", subject);
    if (prior && prior.grant_rev >= access.grant_rev)
      return sameAccess(prior, access)
        ? unchanged
        : refuse("revision-conflict");
    const affected = affectedPartitions(tx, subject, prior, destinations);
    setAccess(tx, "directory", subject, access);
    for (const p of affected) {
      const enabled = input.enabled && destinations.includes(p);
      const body = canonicalJson({
        version: 2,
        enabled,
        snapshot: accessSnapshot({ ...access, enabled: enabled ? 1n : 0n }),
      });
      tx.run(sql`INSERT INTO propagation(p,subject,revision,destination,change_body)
            VALUES ('directory',${subject},${input.revision},${p},${body})`);
    }
    const body = canonicalJson({
      version: 1,
      actor,
      action: "grant",
      target: subject,
      decision: input.enabled ? "enabled" : "disabled",
      recordedAtMs: input.recordedAtMs,
      revision: input.revision,
    });
    tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
          VALUES ('directory','audit',${subject},${input.revision},'grant',${input.recordedAtMs},${body})`);
    return changed;
  }
  return { destinations, decide };
}

/** An owner lease under a superseded revision admits nothing. Release it, so
 * another host waits only for the drain margin. */
function releaseOwnerLeases(
  tx: Queries,
  subject: string,
  revision: number,
  nowMs: number,
) {
  tx.run(sql`UPDATE owner_lease SET released_ms=min(expires_ms,${nowMs})
    WHERE p='work' AND host_id=${subject} AND grant_rev<${revision} AND released_ms IS NULL`);
}

/** An answer cached under an earlier revision may show what the new one no
 * longer covers, so it ends with that revision. A viewer's snapshots go by the
 * name of its principal, and a host's by its own. */
function retireSnapshots(
  tx: Queries,
  partition: string,
  subject: string,
  revision: number,
) {
  const principal = subject.replace(/^viewer:/, "");
  const superseded = sql`p=${partition} AND principal IN (${subject},${principal}) AND grant_rev<${revision}`;
  tx.run(sql`DELETE FROM query_row WHERE p=${partition}
    AND watermark IN (SELECT watermark FROM query_snapshot WHERE ${superseded})`);
  tx.run(sql`DELETE FROM query_snapshot WHERE ${superseded}`);
}

export function directoryOperations<Result>(
  db: Queries,
  mutate: Mutate<Result>,
  now: () => number = Date.now,
) {
  return {
    /** Latest unconfirmed propagation for each subject of one destination. */
    pendingDirectoryGrants(destination: string): GrantPropagation[] {
      const d = identifier(destination);
      if (d === "directory")
        throw new HubStorageError(
          "invalid-input",
          "directory cannot propagate to itself",
        );
      return readQuery(() =>
        db
          .all<{ subject: string; revision: bigint; destination: string }>(
            sql`SELECT propagation.subject,propagation.revision,propagation.destination
            FROM propagation
            WHERE propagation.p='directory' AND propagation.destination=${d}
              AND propagation.confirmed_ms IS NULL
              AND propagation.revision=(
                SELECT max(latest.revision) FROM propagation AS latest
                WHERE latest.p='directory' AND latest.subject=propagation.subject
                  AND latest.destination=propagation.destination)
            ORDER BY propagation.subject COLLATE BINARY`,
          )
          .map((row) => ({
            subject: storedIdentifier(row.subject),
            revision: storedInteger(
              row.revision,
              "grant propagation revision",
              1,
            ),
            destination: storedIdentifier(row.destination),
          })),
      );
    },

    /** The current revision of every subject some partition has not confirmed. */
    unconfirmedDirectoryGrants(): { subject: string; revision: number }[] {
      return readQuery(() =>
        db
          .all<{ subject: string; revision: bigint }>(
            sql`SELECT DISTINCT propagation.subject,propagation.revision
            FROM propagation JOIN access_revision AS access
              ON access.p='directory' AND access.subject=propagation.subject
                AND access.grant_rev=propagation.revision
            WHERE propagation.p='directory' AND propagation.confirmed_ms IS NULL
            ORDER BY propagation.subject COLLATE BINARY`,
          )
          .map((row) => ({
            subject: storedIdentifier(row.subject),
            revision: storedInteger(row.revision, "grant revision", 1),
          })),
      );
    },

    /** Destinations that have not confirmed a grant revision yet. */
    outstandingDirectoryGrants(subject: string, revision: number): string[] {
      const s = identifier(subject);
      const r = safeInteger(revision, "grant propagation revision", 1);
      return readQuery(() =>
        db
          .all<{ destination: string }>(
            sql`SELECT destination FROM propagation
            WHERE p='directory' AND subject=${s} AND revision=${r}
              AND confirmed_ms IS NULL
            ORDER BY destination COLLATE BINARY`,
          )
          .map((row) => storedIdentifier(row.destination)),
      );
    },
    recordDirectoryGrant(input: DirectoryGrant) {
      const decision = directoryGrant(input);
      return mutate("directory", decision.destinations, decision.decide);
    },

    applyDirectoryGrant(input: GrantPropagation) {
      validatePropagation(input);
      const { subject, revision, destination } = input;
      return mutate(destination, ["directory"], (tx) => {
        const grant = readAccess(tx, "directory", subject);
        const obligation = propagation(tx, input);
        if (!grant || grant.grant_rev !== BigInt(revision) || !obligation)
          return refuse("grant-unavailable");
        const { enabled, snapshot } = decodePropagation(obligation.change_body);
        const next = {
          ...grant,
          enabled: enabled && grant.enabled === 1n ? 1n : 0n,
        };
        if (snapshot !== undefined && snapshot !== accessSnapshot(next))
          return refuse("grant-unavailable");
        const local = readAccess(tx, destination, subject);
        if (local && local.grant_rev >= next.grant_rev)
          return sameAccess(local, next)
            ? unchanged
            : refuse("revision-conflict");
        setAccess(tx, destination, subject, next);
        retireSnapshots(tx, destination, subject, revision);
        if (destination === "work")
          releaseOwnerLeases(
            tx,
            subject,
            revision,
            safeInteger(now(), "Hub clock"),
          );
        return changed;
      });
    },

    confirmDirectoryGrant(input: GrantPropagation, confirmedAtMs: number) {
      validatePropagation(input);
      safeInteger(confirmedAtMs, "grant confirmation time");
      const { destination } = input;
      return mutate("directory", [destination], (tx) =>
        confirmPropagation(tx, input, confirmedAtMs),
      );
    },

    /** Confirm a directory change only after all of its destinations applied it. */
    confirmDirectoryChange(
      subject: string,
      revision: number,
      confirmedAtMs: number,
    ) {
      identifier(subject);
      safeInteger(revision, "grant confirmation revision", 1);
      safeInteger(confirmedAtMs, "grant confirmation time");
      return mutate("directory", [], (tx) => {
        if (
          readAccess(tx, "directory", subject)?.grant_rev !== BigInt(revision)
        )
          return refuse("grant-unavailable");
        const destinations = tx.all<{ destination: string }>(sql`
          SELECT destination FROM propagation WHERE p='directory' AND subject=${subject} AND revision=${revision}
            AND confirmed_ms IS NULL ORDER BY destination COLLATE BINARY`);
        for (const { destination } of destinations) {
          if (!readHead(tx, destination)) return refuse("missing-partition");
          const applied = confirmPropagation(
            tx,
            { subject, revision, destination },
            confirmedAtMs,
          );
          if (!applied.ok) return applied;
        }
        return destinations.length ? changed : unchanged;
      });
    },
  };
}
