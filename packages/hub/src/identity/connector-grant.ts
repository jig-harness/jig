// Scope: the live grant of an enrolled connector, as the intake reads it: from
// the enrollment in the directory partition, with each repository it names
// resolved to the stable ID the operator configured.
import type {
  IntegrationIntakeGrant,
  IntegrationSourceBinding,
  SourceIntakeOptions,
} from "../server.ts";
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import type { RecoveredHubStorage } from "../storage/recovered.ts";

/** A repository a connector may report about. Its name can change, so its
 * facts are kept under the ID. */
export interface ConnectorRepository {
  /** The forge, as reports and grants name it. */
  readonly sourceInstanceId: string;
  readonly repositoryId: string;
  /** `owner/repository`, as a grant has to name it. */
  readonly name: string;
  /** Names a report may still carry. */
  readonly formerNames: readonly string[];
}

/**
 * The grants of the enrolled connectors. `read` answers the grant behind one
 * authenticated request. Nothing is kept between
 * reads: a revoked, expired or replaced credential and a host process that was
 * restarted elsewhere all hold no grant at the next read.
 */
export function connectorGrants(
  hub: Pick<RecoveredHubStorage, "enrollments" | "findCredential">,
  repositories: readonly ConnectorRepository[],
): {
  read: SourceIntakeOptions["readGrant"];
  active(): IntegrationIntakeGrant[];
} {
  const resolve = (
    binding: IntegrationSourceBinding,
  ): IntegrationSourceBinding => {
    const repository = repositories.find(
      ({ sourceInstanceId, name }) =>
        sourceInstanceId === binding.sourceInstanceId && name === binding.scope,
    );
    return repository === undefined
      ? binding
      : {
          ...binding,
          repositoryId: repository.repositoryId,
          aliases: repository.formerNames,
        };
  };
  const grantOf = (
    { hostId, grantRevision, scope, grantExpiresAtMs }: StoredEnrollment,
    expiresAtMs = grantExpiresAtMs,
  ): IntegrationIntakeGrant => ({
    hostId,
    revision: grantRevision,
    expiresAtMs: Math.min(expiresAtMs, grantExpiresAtMs),
    sourceBindings: (scope.sourceBindings ?? []).map(resolve),
  });
  return {
    read({ credentialId, incarnation }) {
      const found = hub.findCredential(credentialId);
      return found?.live &&
        found.credential.revokedAtMs === null &&
        found.enrollment.role === "integration" &&
        found.incarnation === incarnation
        ? grantOf(found.enrollment, found.credential.expiresAtMs)
        : undefined;
    },
    active: () =>
      hub
        .enrollments()
        .filter(
          ({ role, status }) => role === "integration" && status === "active",
        )
        .map((enrollment) => grantOf(enrollment)),
  };
}
