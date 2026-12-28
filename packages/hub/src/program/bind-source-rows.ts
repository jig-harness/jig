// Scope: the rows in which `bind-source list` and `check` show a Linear team's
// binding, and which of its repositories a person confirmed.
import type { VerifiedBinding } from "../core/source-bindings/binding.ts";
import { confirmsRepository } from "../core/source-bindings/mode-record.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import type { GithubRepository } from "../intake/index.ts";
import { repoFullName } from "./bind-source-check.ts";
import type { LinearTeamInfo } from "./bind-source-client.ts";
import { bindingSummary } from "./bind-source-preview.ts";
import { GITHUB_FORGE, targetOf } from "./sources-config.ts";

export const repoSubjectOf = (
  ownerId: string,
  repoId: string,
): SourceSubject => ({
  kind: "repository",
  forgeId: GITHUB_FORGE,
  ownerId,
  repoId,
});

/** Whether a person confirmed each mapped repository for the team. */
export const confirmations = (
  repositories: readonly GithubRepository[],
  binding: VerifiedBinding,
) =>
  repositories.map((repository) => ({
    name: repoFullName(repository),
    repositoryId: repository.repositoryId,
    confirmed:
      binding.mode === "managed" &&
      confirmsRepository(binding.trackerBinding, targetOf(repository)),
  }));

const confirmationText = (rows: ReturnType<typeof confirmations>) =>
  rows
    .map(({ name, confirmed }) => (confirmed ? name : `${name} (unconfirmed)`))
    .join(", ");

export function linearBindingRow(options: {
  readonly organizationId: string;
  readonly teamId: string;
  readonly info: LinearTeamInfo | undefined;
  readonly repoId: string | null;
  readonly repo: { readonly owner: string; readonly name: string } | undefined;
  readonly verified: VerifiedBinding;
  readonly instanceId: string;
  readonly driftReason: string | null;
  /** The repositories by label, each with whether a person confirmed it. */
  readonly repositories: ReturnType<typeof confirmations> | undefined;
}) {
  const { organizationId, teamId, info, repoId, repo, verified, instanceId } =
    options;
  const recorded =
    verified.mode === "managed" ? verified.trackerBinding : undefined;
  return {
    organizationId,
    teamId,
    teamKey: info?.key ?? null,
    teamName: info?.name ?? null,
    archivedAt: info?.archivedAt ?? null,
    repositoryId: repoId,
    repository: repo ? `${repo.owner}/${repo.name}` : null,
    boundRepositoryId: recorded?.targetRepository.repoId ?? null,
    boundTeamKey: recorded?.namespaceKey ?? null,
    boundTeamName: recorded?.namespaceName ?? null,
    drift: options.driftReason,
    ...(options.repositories ? { repositories: options.repositories } : {}),
    ...bindingSummary(verified, instanceId),
  };
}

/** Each mapped repository of the team: confirmed for it, and bound to a Hub. */
export async function mappedBindings(
  { repositories }: { readonly repositories: readonly GithubRepository[] },
  teamBinding: VerifiedBinding,
  bindingOf: (
    subject: SourceSubject,
    source: string,
  ) => Promise<VerifiedBinding>,
) {
  const rows = [];
  for (const [at, row] of confirmations(repositories, teamBinding).entries()) {
    const ownerId = repositories[at]?.ownerId ?? "";
    const subject = repoSubjectOf(ownerId, row.repositoryId);
    rows.push({ ...row, binding: (await bindingOf(subject, row.name)).mode });
  }
  return rows;
}

type BindingRow = ReturnType<typeof bindingSummary>;

/** The list as a person reads it. */
export function printBindingRows(
  instanceId: string,
  linearRows: readonly ReturnType<typeof linearBindingRow>[],
  githubRows: readonly (BindingRow & {
    readonly repository: string;
    readonly repositoryId: string;
  })[],
): void {
  console.log(`Hub instance: ${instanceId}`);
  for (const row of linearRows) {
    const holder = row.pinnedInstanceId ? ` [${row.pinnedInstanceId}]` : "";
    const archived = row.archivedAt ? " [archived]" : "";
    const drift = row.drift ? ` [DRIFT: ${row.drift}]` : "";
    console.log(
      `linear  ${row.teamKey ?? "?"} (${row.teamId}) -> ${row.repositories ? confirmationText(row.repositories) : (row.repository ?? "(unmapped)")}  ${row.mode}@${row.authorityGeneration}${holder}${archived}${drift}`,
    );
  }
  for (const row of githubRows) {
    const holder = row.pinnedInstanceId ? ` [${row.pinnedInstanceId}]` : "";
    console.log(
      `github  ${row.repository} (${row.repositoryId})  ${row.mode}@${row.authorityGeneration}${holder}`,
    );
  }
}
