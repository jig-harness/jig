// Scope: the one key the Hub reads each tracker beside GitHub with, and the
// repositories whose viewers hear that the tracker refuses it.
import { type SourceKind, sourceKindOf } from "@jig/protocol/source-kind";
import {
  configuredSubjects,
  type SourcesConfig,
  targetRepositoriesOf,
} from "./sources-config.ts";

const NAMES: Readonly<Record<string, string>> = {
  github: "GitHub",
  linear: "Linear",
  jira: "Jira",
};

/** How people write the name of a source of this kind. */
const sourceName = (kind: SourceKind): string =>
  NAMES[kind] ?? `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`;

/** What Health says while a tracker refuses the Hub's key. */
export const refusedKeyReason = (kind: SourceKind): string => {
  const name = sourceName(kind);
  return `${name} refuses the key the Hub reads it with. Replace the ${name} token file; this clears at the next read ${name} answers.`;
};

export interface TrackerCredential {
  readonly kind: SourceKind;
  /** Names the credential in the token alarm. No GitHub owner's ID looks so. */
  readonly alarmId: string;
  /** `owner/name` in lower case. */
  readonly repoIds: readonly string[];
}

/** The alarm of the Jira sign-ins on this machine. No configured source has
 * them, so the credential is always known, and it is silent until one is heard. */
const JIRA_SIGN_IN = { kind: "jira", alarmId: "tracker:jira" } as const;

/** Every configured tracker, and the Jira sign-in. One with a namespace that
 * goes to no repository concerns the viewers of them all, so a refusal always
 * reaches somebody. */
export function trackerCredentials(
  config: SourcesConfig,
): readonly TrackerCredential[] {
  const repositories = config.github?.repositories ?? [];
  const everyId = repositories.map(({ repositoryId }) => repositoryId);
  const mapped = new Map<SourceKind, Set<string>>();
  for (const subject of configuredSubjects(config)) {
    if (subject.kind !== "tracker") continue;
    const kind = sourceKindOf(subject.trackerInstanceId);
    const ids = mapped.get(kind) ?? new Set<string>();
    mapped.set(kind, ids);
    const targets = targetRepositoriesOf(config, subject);
    for (const id of targets?.map(({ repoId }) => repoId) ?? everyId)
      ids.add(id);
  }
  const namesOf = (ids: ReadonlySet<string>) =>
    repositories
      .filter(({ repositoryId }) => ids.has(repositoryId))
      .map(({ owner, name }) => `${owner}/${name}`.toLowerCase());
  return [
    ...[...mapped].map(([kind, ids]) => ({
      kind,
      alarmId: `tracker:${kind}`,
      repoIds: namesOf(ids),
    })),
    { ...JIRA_SIGN_IN, repoIds: namesOf(new Set(everyId)) },
  ];
}
