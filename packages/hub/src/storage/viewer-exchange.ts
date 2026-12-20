// Scope: durable viewer exchange-version policy and session bindings in the
// directory partition (captured into the independent recovery log). Enforces
// session & cursor binding to negotiated exchange/operation versions, keeps
// browser packageDigest advisory, and immediately invalidates bound sessions
// when an exchange version is withdrawn or credentials are revoked.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  type Queries,
  readQuery,
  refuse,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import type {
  ViewerExchangePolicyRecord,
  ViewerSessionBindingRecord,
} from "./rollout-types.ts";

interface PolicyRow {
  exchange_version: bigint;
  status: "admitted" | "withdrawn";
  successor_version: bigint | null;
  updated_by: string;
  updated_at_ms: bigint;
}

interface BindingRow {
  binding_id: string;
  principal_id: string;
  audience: "browser" | "cli" | "mcp";
  exchange_version: bigint;
  operations_json: string;
  advisory_package_digest: string | null;
  grant_revision: bigint;
  negotiated_at_ms: bigint;
  invalidated_at_ms: bigint | null;
  invalidation_reason: string | null;
}

function toPolicy(row: PolicyRow): ViewerExchangePolicyRecord {
  return {
    exchangeVersion: storedInteger(
      row.exchange_version,
      "viewer_exchange_policy.exchange_version",
    ),
    status: row.status,
    successorVersion:
      row.successor_version === null
        ? null
        : storedInteger(
            row.successor_version,
            "viewer_exchange_policy.successor_version",
          ),
    updatedBy: row.updated_by,
    updatedAtMs: storedInteger(
      row.updated_at_ms,
      "viewer_exchange_policy.updated_at_ms",
    ),
  };
}

function toBinding(row: BindingRow): ViewerSessionBindingRecord {
  return {
    bindingId: row.binding_id,
    principalId: row.principal_id,
    audience: row.audience,
    exchangeVersion: storedInteger(
      row.exchange_version,
      "viewer_session_binding.exchange_version",
    ),
    operations: parseStoredJson(row.operations_json) as Readonly<
      Record<string, number>
    >,
    advisoryPackageDigest: row.advisory_package_digest,
    grantRevision: storedInteger(
      row.grant_revision,
      "viewer_session_binding.grant_revision",
    ),
    negotiatedAtMs: storedInteger(
      row.negotiated_at_ms,
      "viewer_session_binding.negotiated_at_ms",
    ),
    invalidatedAtMs:
      row.invalidated_at_ms === null
        ? null
        : storedInteger(
            row.invalidated_at_ms,
            "viewer_session_binding.invalidated_at_ms",
          ),
    invalidationReason: row.invalidation_reason,
  };
}

/** Reads every recorded policy row. When none exists, version 1 is admitted by default. */
function readViewerExchangePolicies(
  tx: Queries,
): readonly ViewerExchangePolicyRecord[] {
  return tx
    .all<PolicyRow>(
      sql`SELECT exchange_version,status,successor_version,updated_by,updated_at_ms
        FROM viewer_exchange_policy WHERE p='directory' ORDER BY exchange_version`,
    )
    .map(toPolicy);
}

function admittedExchangeVersions(tx: Queries): readonly number[] {
  const rows = readViewerExchangePolicies(tx);
  if (rows.length === 0) return [1];
  const admitted = rows
    .filter((row) => row.status === "admitted")
    .map((row) => row.exchangeVersion);
  return admitted;
}

function withdrawnExchangeVersions(tx: Queries): readonly number[] {
  return readViewerExchangePolicies(tx)
    .filter((row) => row.status === "withdrawn")
    .map((row) => row.exchangeVersion);
}

function isViewerExchangeVersionAdmitted(
  tx: Queries,
  version: number,
): boolean {
  return admittedExchangeVersions(tx).includes(version);
}

/** Invalidates all active negotiated viewer exchange bindings for a principal. */
export function invalidatePrincipalViewerBindings(
  tx: Queries,
  principalId: string,
  nowMs: number,
  reason: string,
): void {
  tx.run(
    sql`UPDATE viewer_session_binding
      SET invalidated_at_ms=${nowMs}, invalidation_reason=${reason}
      WHERE p='directory' AND principal_id=${principalId} AND invalidated_at_ms IS NULL`,
  );
}

/** Invalidates a specific binding (e.g., on single token or browser session revocation). */
export function invalidateViewerBindingById(
  tx: Queries,
  bindingId: string,
  nowMs: number,
  reason: string,
): void {
  tx.run(
    sql`UPDATE viewer_session_binding
      SET invalidated_at_ms=${nowMs}, invalidation_reason=${reason}
      WHERE p='directory' AND binding_id=${bindingId} AND invalidated_at_ms IS NULL`,
  );
}

interface CheckViewerExchangeInput {
  readonly bindingId: string;
  readonly principalId: string;
  readonly grantRevision: number;
  readonly operation?: string;
  readonly operationVersion?: number;
  readonly requireExactGrant?: boolean;
}

type CheckViewerExchangeResult =
  | { readonly ok: true; readonly binding: ViewerSessionBindingRecord }
  | {
      readonly ok: false;
      readonly code: "version-incompatible" | "unauthorized" | "grant-changed";
      readonly reason: string;
    };

function resolveUnboundViewerExchange(
  readDb: Queries,
  input: CheckViewerExchangeInput,
  clock: () => number,
): CheckViewerExchangeResult {
  if (
    input.operationVersion !== undefined &&
    !isViewerExchangeVersionAdmitted(readDb, input.operationVersion)
  ) {
    return {
      ok: false,
      code: "version-incompatible",
      reason: `Viewer exchange version ${input.operationVersion} has been withdrawn; reload and start a fresh viewer.hello exchange.`,
    };
  }
  const defaultVersion = admittedExchangeVersions(readDb)[0];
  if (defaultVersion === undefined) {
    return {
      ok: false,
      code: "version-incompatible",
      reason: "No viewer exchange version is currently admitted.",
    };
  }
  return {
    ok: true,
    binding: {
      bindingId: input.bindingId,
      principalId: input.principalId,
      audience: "browser",
      exchangeVersion: defaultVersion,
      operations: {},
      advisoryPackageDigest: null,
      grantRevision: input.grantRevision,
      negotiatedAtMs: clock(),
      invalidatedAtMs: null,
      invalidationReason: null,
    },
  };
}

function validateBoundViewerExchange(
  readDb: Queries,
  binding: ViewerSessionBindingRecord,
  input: CheckViewerExchangeInput,
): CheckViewerExchangeResult {
  if (binding.principalId !== input.principalId) {
    return {
      ok: false,
      code: "unauthorized",
      reason: "Viewer session binding belongs to another principal.",
    };
  }
  if (binding.invalidatedAtMs !== null) {
    return binding.invalidationReason === "version-withdrawn"
      ? {
          ok: false,
          code: "version-incompatible",
          reason: `Viewer exchange version ${binding.exchangeVersion} was withdrawn; reload or install a verified successor and start a fresh viewer.hello exchange.`,
        }
      : {
          ok: false,
          code: "unauthorized",
          reason:
            "Viewer session was invalidated; start a fresh viewer.hello exchange to rejoin.",
        };
  }
  if (!isViewerExchangeVersionAdmitted(readDb, binding.exchangeVersion)) {
    return {
      ok: false,
      code: "version-incompatible",
      reason: `Viewer exchange version ${binding.exchangeVersion} is no longer admitted.`,
    };
  }
  if (
    input.requireExactGrant &&
    binding.grantRevision !== input.grantRevision
  ) {
    return {
      ok: false,
      code: "grant-changed",
      reason: "Viewer grant changed; start a fresh viewer.hello exchange.",
    };
  }
  const boundOpVersion =
    input.operation !== undefined
      ? binding.operations[input.operation]
      : undefined;
  if (
    boundOpVersion !== undefined &&
    input.operationVersion !== undefined &&
    boundOpVersion !== input.operationVersion
  ) {
    return {
      ok: false,
      code: "version-incompatible",
      reason: `Operation ${input.operation} v${input.operationVersion} disagrees with negotiated v${boundOpVersion}.`,
    };
  }
  return { ok: true, binding };
}

export function viewerExchangeOperations(
  readDb: Queries,
  mutate: RecoveryMutation,
  clock: () => number,
) {
  const liveBindings = new Map<string, ViewerSessionBindingRecord>();

  function isCredentialOrGrantRevoked(
    binding: ViewerSessionBindingRecord,
  ): boolean {
    const nowMs = clock();
    const grant = first<{ enabled: bigint; expires_ms: bigint }>(
      readDb,
      sql`SELECT enabled,expires_ms FROM access_revision
        WHERE p='directory' AND subject=${`viewer:${binding.principalId}`}
        ORDER BY grant_rev DESC LIMIT 1`,
    );
    if (
      grant &&
      (grant.enabled === 0n ||
        storedInteger(grant.expires_ms, "access_revision.expires_ms") <= nowMs)
    ) {
      return true;
    }
    if (binding.bindingId.startsWith("session:")) {
      const hash = binding.bindingId.slice("session:".length);
      const cred = first<{ revoked_ms: bigint | null; expires_ms: bigint }>(
        readDb,
        sql`SELECT revoked_ms,expires_ms FROM credential
          WHERE p='directory' AND kind='viewer-session' AND secret_hash=${hash} LIMIT 1`,
      );
      if (
        cred &&
        (cred.revoked_ms !== null ||
          storedInteger(cred.expires_ms, "credential.expires_ms") <= nowMs)
      ) {
        return true;
      }
    } else if (binding.bindingId.startsWith("token:")) {
      const tokenId = binding.bindingId.slice("token:".length);
      const cred = first<{ revoked_ms: bigint | null; expires_ms: bigint }>(
        readDb,
        sql`SELECT revoked_ms,expires_ms FROM credential
          WHERE p='directory' AND kind='viewer-token' AND credential_id=${tokenId} LIMIT 1`,
      );
      if (
        cred &&
        (cred.revoked_ms !== null ||
          storedInteger(cred.expires_ms, "credential.expires_ms") <= nowMs)
      ) {
        return true;
      }
    }
    return false;
  }

  function lookupBinding(
    bindingId: string,
  ): ViewerSessionBindingRecord | undefined {
    const durableRow = first<BindingRow>(
      readDb,
      sql`SELECT binding_id,principal_id,audience,exchange_version,operations_json,
          advisory_package_digest,grant_revision,negotiated_at_ms,invalidated_at_ms,invalidation_reason
        FROM viewer_session_binding WHERE p='directory' AND binding_id=${bindingId}`,
    );
    const live = liveBindings.get(bindingId);
    let resolved: ViewerSessionBindingRecord | undefined;
    if (durableRow) {
      const durable = toBinding(durableRow);
      if (durable.invalidatedAtMs !== null) return durable;
      resolved =
        live && live.negotiatedAtMs >= durable.negotiatedAtMs ? live : durable;
    } else {
      resolved = live;
    }
    if (
      resolved &&
      resolved.invalidatedAtMs === null &&
      isCredentialOrGrantRevoked(resolved)
    ) {
      const invalidated: ViewerSessionBindingRecord = {
        ...resolved,
        invalidatedAtMs: clock(),
        invalidationReason: "credential-revoked",
      };
      liveBindings.delete(bindingId);
      return invalidated;
    }
    return resolved;
  }

  return {
    viewerExchangePolicies: () =>
      readQuery(() => readViewerExchangePolicies(readDb)),

    admittedViewerExchangeVersions: () =>
      readQuery(() => admittedExchangeVersions(readDb)),

    withdrawnViewerExchangeVersions: () =>
      readQuery(() => withdrawnExchangeVersions(readDb)),

    isViewerExchangeVersionAdmitted: (version: number) =>
      readQuery(() => isViewerExchangeVersionAdmitted(readDb, version)),

    /** Admits a verified viewer exchange version (e.g. a successor before withdrawal). */
    admitViewerExchangeVersion(version: number, actor: string) {
      return mutate("directory", [], (tx) => {
        if (!Number.isSafeInteger(version) || version < 1)
          return refuse("invalid-request");
        const nowMs = clock();
        const existing = first<PolicyRow>(
          tx,
          sql`SELECT exchange_version,status,successor_version,updated_by,updated_at_ms
            FROM viewer_exchange_policy WHERE p='directory' AND exchange_version=${version}`,
        );
        if (existing?.status === "admitted") {
          return { ...unchanged, policy: toPolicy(existing) };
        }
        // Seed version 1 if admitting version > 1 on a fresh table so v1 isn't silently dropped.
        if (version > 1 && readViewerExchangePolicies(tx).length === 0) {
          tx.run(
            sql`INSERT INTO viewer_exchange_policy(p,exchange_version,status,successor_version,updated_by,updated_at_ms)
              VALUES ('directory',1,'admitted',NULL,${actor},${nowMs})`,
          );
        }
        tx.run(
          sql`INSERT INTO viewer_exchange_policy(p,exchange_version,status,successor_version,updated_by,updated_at_ms)
            VALUES ('directory',${version},'admitted',NULL,${actor},${nowMs})
            ON CONFLICT(p,exchange_version) DO UPDATE SET
              status='admitted', successor_version=NULL, updated_by=excluded.updated_by, updated_at_ms=excluded.updated_at_ms`,
        );
        tx.run(
          sql`INSERT INTO rollout_audit(p,audit_id,action,actor,scope,evidence_json,recorded_at_ms,result)
            VALUES ('directory',${`audit-admit-ve-${version}-${nowMs}-${crypto.randomUUID().slice(0, 8)}`},
              'viewer-exchange.admit',${actor},'fleet',
              ${canonicalJson({ exchangeVersion: version })},${nowMs},'admitted')`,
        );
        return {
          ...changed,
          policy: {
            exchangeVersion: version,
            status: "admitted" as const,
            successorVersion: null,
            updatedBy: actor,
            updatedAtMs: nowMs,
          },
        };
      });
    },

    /** Withdraws a viewer exchange version after verifying an admitted successor
     * exists, invalidating every active session binding on that version. */
    withdrawViewerExchangeVersion(
      version: number,
      successorVersion: number,
      actor: string,
    ) {
      return mutate("directory", [], (tx) => {
        if (
          !Number.isSafeInteger(version) ||
          version < 1 ||
          !Number.isSafeInteger(successorVersion) ||
          successorVersion < 1 ||
          successorVersion === version
        ) {
          return refuse("invalid-request");
        }
        const admitted = admittedExchangeVersions(tx);
        if (!admitted.includes(successorVersion)) {
          return refuse("missing-predecessor");
        }
        const nowMs = clock();
        const existing = first<PolicyRow>(
          tx,
          sql`SELECT exchange_version,status,successor_version,updated_by,updated_at_ms
            FROM viewer_exchange_policy WHERE p='directory' AND exchange_version=${version}`,
        );
        if (existing?.status === "withdrawn") {
          return {
            ...unchanged,
            policy: toPolicy(existing),
            invalidatedBindings: 0,
          };
        }
        tx.run(
          sql`INSERT INTO viewer_exchange_policy(p,exchange_version,status,successor_version,updated_by,updated_at_ms)
            VALUES ('directory',${version},'withdrawn',${successorVersion},${actor},${nowMs})
            ON CONFLICT(p,exchange_version) DO UPDATE SET
              status='withdrawn', successor_version=excluded.successor_version,
              updated_by=excluded.updated_by, updated_at_ms=excluded.updated_at_ms`,
        );
        const affected = tx.all<{ binding_id: string }>(
          sql`UPDATE viewer_session_binding
            SET invalidated_at_ms=${nowMs}, invalidation_reason='version-withdrawn'
            WHERE p='directory' AND exchange_version=${version} AND invalidated_at_ms IS NULL
            RETURNING binding_id`,
        );
        let liveInvalidated = 0;
        for (const [id, binding] of liveBindings) {
          if (
            binding.exchangeVersion === version &&
            binding.invalidatedAtMs === null
          ) {
            liveBindings.set(id, {
              ...binding,
              invalidatedAtMs: nowMs,
              invalidationReason: "version-withdrawn",
            });
            liveInvalidated += 1;
          }
        }
        const totalInvalidated = affected.length + liveInvalidated;
        tx.run(
          sql`INSERT INTO rollout_audit(p,audit_id,action,actor,scope,evidence_json,recorded_at_ms,result)
            VALUES ('directory',${`audit-withdraw-ve-${version}-${nowMs}-${crypto.randomUUID().slice(0, 8)}`},
              'viewer-exchange.withdraw',${actor},'fleet',
              ${canonicalJson({
                exchangeVersion: version,
                successorVersion,
                invalidatedBindings: totalInvalidated,
              })},${nowMs},'withdrawn')`,
        );
        return {
          ...changed,
          policy: {
            exchangeVersion: version,
            status: "withdrawn" as const,
            successorVersion,
            updatedBy: actor,
            updatedAtMs: nowMs,
          },
          invalidatedBindings: totalInvalidated,
        };
      });
    },

    /** Records the negotiated exchange and operation versions for a viewer session
     * during `viewer.hello` without stalling on the single-writer queue, storing
     * any reported browser packageDigest strictly as advisory metadata. */
    recordViewerExchangeHandshake(input: {
      readonly bindingId: string;
      readonly principalId: string;
      readonly audience: "browser" | "cli" | "mcp";
      readonly exchangeVersion: number;
      readonly operations: Readonly<Record<string, number>>;
      readonly advisoryPackageDigest?: string;
      readonly grantRevision: number;
    }):
      | { readonly ok: true; readonly binding: ViewerSessionBindingRecord }
      | { readonly ok: false; readonly code: "version-incompatible" } {
      return readQuery(() => {
        if (!isViewerExchangeVersionAdmitted(readDb, input.exchangeVersion)) {
          return { ok: false as const, code: "version-incompatible" as const };
        }
        const binding: ViewerSessionBindingRecord = {
          bindingId: input.bindingId,
          principalId: input.principalId,
          audience: input.audience,
          exchangeVersion: input.exchangeVersion,
          operations: input.operations,
          advisoryPackageDigest: input.advisoryPackageDigest ?? null,
          grantRevision: input.grantRevision,
          negotiatedAtMs: clock(),
          invalidatedAtMs: null,
          invalidationReason: null,
        };
        liveBindings.set(input.bindingId, binding);
        return { ok: true as const, binding };
      });
    },

    /** Durably records a negotiated viewer exchange binding in the recovery log. */
    bindViewerExchangeSession(input: {
      readonly bindingId: string;
      readonly principalId: string;
      readonly audience: "browser" | "cli" | "mcp";
      readonly exchangeVersion: number;
      readonly operations: Readonly<Record<string, number>>;
      readonly advisoryPackageDigest?: string;
      readonly grantRevision: number;
    }) {
      return mutate("directory", [], (tx) => {
        if (!isViewerExchangeVersionAdmitted(tx, input.exchangeVersion)) {
          return refuse("version-incompatible");
        }
        const nowMs = clock();
        const opsJson = canonicalJson(input.operations);
        const advisory = input.advisoryPackageDigest ?? null;
        tx.run(
          sql`INSERT INTO viewer_session_binding(
              p,binding_id,principal_id,audience,exchange_version,operations_json,
              advisory_package_digest,grant_revision,negotiated_at_ms,invalidated_at_ms,invalidation_reason
            ) VALUES (
              'directory',${input.bindingId},${input.principalId},${input.audience},
              ${input.exchangeVersion},${opsJson},${advisory},${input.grantRevision},${nowMs},NULL,NULL
            )
            ON CONFLICT(p,binding_id) DO UPDATE SET
              principal_id=excluded.principal_id,
              audience=excluded.audience,
              exchange_version=excluded.exchange_version,
              operations_json=excluded.operations_json,
              advisory_package_digest=excluded.advisory_package_digest,
              grant_revision=excluded.grant_revision,
              negotiated_at_ms=excluded.negotiated_at_ms,
              invalidated_at_ms=NULL,
              invalidation_reason=NULL`,
        );
        return {
          ...changed,
          binding: {
            bindingId: input.bindingId,
            principalId: input.principalId,
            audience: input.audience,
            exchangeVersion: input.exchangeVersion,
            operations: input.operations,
            advisoryPackageDigest: advisory,
            grantRevision: input.grantRevision,
            negotiatedAtMs: nowMs,
            invalidatedAtMs: null,
            invalidationReason: null,
          } satisfies ViewerSessionBindingRecord,
        };
      });
    },

    /** Looks up a negotiated viewer session binding by stable session/token/front key. */
    findViewerExchangeBinding(
      bindingId: string,
    ): ViewerSessionBindingRecord | undefined {
      return readQuery(() => lookupBinding(bindingId));
    },

    /** Verifies whether a binding's negotiated exchange version is still admitted
     * and not invalidated, and supports the requested operation version. */
    checkViewerExchangeBinding(input: {
      readonly bindingId: string;
      readonly principalId: string;
      readonly grantRevision: number;
      readonly operation?: string;
      readonly operationVersion?: number;
      readonly requireExactGrant?: boolean;
    }):
      | { readonly ok: true; readonly binding: ViewerSessionBindingRecord }
      | {
          readonly ok: false;
          readonly code:
            | "version-incompatible"
            | "unauthorized"
            | "grant-changed";
          readonly reason: string;
        } {
      return readQuery(() => {
        const binding = lookupBinding(input.bindingId);
        if (!binding) {
          return resolveUnboundViewerExchange(readDb, input, clock);
        }
        return validateBoundViewerExchange(readDb, binding, input);
      });
    },

    /** Lists active viewer session bindings, optionally filtered by an advisory
     * browser packageDigest so operators can locate candidate sessions to revoke. */
    listViewerSessionBindings(advisoryPackageDigest?: string) {
      return readQuery(() => {
        const merged = new Map<string, ViewerSessionBindingRecord>();
        const rows = readDb.all<BindingRow>(
          sql`SELECT binding_id,principal_id,audience,exchange_version,operations_json,
              advisory_package_digest,grant_revision,negotiated_at_ms,invalidated_at_ms,invalidation_reason
            FROM viewer_session_binding
            WHERE p='directory' AND invalidated_at_ms IS NULL`,
        );
        for (const row of rows) {
          const b = toBinding(row);
          merged.set(b.bindingId, b);
        }
        for (const [id, b] of liveBindings) {
          if (b.invalidatedAtMs === null) merged.set(id, b);
          else merged.delete(id);
        }
        return [...merged.values()]
          .filter(
            (b) =>
              b.invalidatedAtMs === null &&
              !isCredentialOrGrantRevoked(b) &&
              isViewerExchangeVersionAdmitted(readDb, b.exchangeVersion) &&
              (advisoryPackageDigest === undefined ||
                b.advisoryPackageDigest === advisoryPackageDigest),
          )
          .sort((a, b) => b.negotiatedAtMs - a.negotiatedAtMs)
          .map((b) => ({
            ...b,
            advisoryOnly: true as const,
          }));
      });
    },
  };
}
