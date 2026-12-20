// Scope: the live grant of an enrolled connector, as the intake reads it: from
// the enrollment in the directory partition, with each repository it names
// resolved to the stable ID the operator configured.
import type {
  IntegrationSourceBinding,
  SourceIntakeOptions,
} from "../server.ts";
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
 * The grant behind one authenticated request. Nothing is kept between reads: a
 * revoked, expired or replaced credential and a host process that was
 * restarted elsewhere all hold no grant at the next read.
 */
export function connectorGrants(
  hub: Pick<RecoveredHubStorage, "findCredential">,
  repositories: readonly ConnectorRepository[],
): SourceIntakeOptions["readGrant"] {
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
  return ({ credentialId, incarnation }) => {
    const found = hub.findCredential(credentialId);
    if (
      !found?.live ||
      found.credential.revokedAtMs !== null ||
      found.enrollment.role !== "integration" ||
      found.incarnation !== incarnation
    )
      return undefined;
    const { hostId, grantRevision, scope, grantExpiresAtMs } = found.enrollment;
    return {
      hostId,
      revision: grantRevision,
      expiresAtMs: Math.min(found.credential.expiresAtMs, grantExpiresAtMs),
      sourceBindings: (scope.sourceBindings ?? []).map(resolve),
    };
  };
}
