// Scope: the operator's `bind-source` commands (OP-ID-11): bind a configured
// repository or tracker team in this Hub's own store, end a binding, list who
// serves what, and confirm an owner after a restore. An owner with a registry
// keeps its bindings there, and no command here changes one.
import { sourceKindOf } from "@jig/protocol/source-kind";
import {
  confirmsRepository,
  type TrackerBinding,
} from "../core/source-bindings/mode-record.ts";
import { isRefusal, type Refusal } from "../core/source-bindings/refusals.ts";
import { CONVENTION_REPOSITORY } from "../core/source-bindings/registry-location.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import {
  ANOTHER_HUB,
  type BindingPlace,
  REGISTRY_REQUIRED,
  type ScopeAnswer,
  type SourceScope,
  UNCONFIRMED,
} from "../intake/index.ts";
import type { EvidenceOf, RecoveredHubStorage } from "../storage/index.ts";
import { RefusedCommand } from "./administration-input.ts";
import { createGiveBack, takeBackHint } from "./give-back.ts";
import { type StoppedProject, stoppedProjects } from "./stopped-projects.ts";
import { createRegistryMoves, type RegistryOf } from "./registry-moves.ts";
import {
  configuredSubjects,
  inNamedRegistry,
  type SourcesConfig,
  targetOf,
  teamTargets,
} from "./sources-config.ts";

export interface NamedSource {
  readonly subject: SourceSubject;
  /** `owner/name` in lower case, or the ID of a team. */
  readonly source: string;
  /** The login of the account, or the ID of the workspace. */
  readonly owner: string;
}

export interface SourceBindingOptions {
  readonly config: SourcesConfig;
  readonly storage: Pick<
    RecoveredHubStorage,
    | "fence"
    | "storedSource"
    | "bindSource"
    | "removeSource"
    | "confirmSourceOwner"
    | "storedHistories"
    | "moveToRegistry"
    | "moveFromRegistry"
    | "markGiveBack"
    | "openSourceWork"
    | "leftOpen"
    | "releaseGiveBackStops"
    | "recordWorkControl"
    | "sourceItem"
  >;
  readonly nowMs: () => number;
  readonly instanceId: string;
  readonly scope: SourceScope;
  /** Whether GitHub shows a registry of the owner by the naming convention. */
  readonly keepsRegistry: (ownerId: string) => Promise<boolean | Refusal>;
  readonly registryOf: RegistryOf;
  readonly onChange: () => void;
}

/** Every configured source by the name an operator gives it. */
function namedSources(config: SourcesConfig): readonly NamedSource[] {
  const repositories = new Map(
    (config.github?.repositories ?? []).map((repository) => [
      repository.repositoryId,
      repository,
    ]),
  );
  return configuredSubjects(config).map((subject) => {
    if (subject.kind === "tracker")
      return {
        subject,
        source: subject.trackerNamespace,
        owner: subject.trackerInstanceId,
      };
    const { owner = "", name = "" } = repositories.get(subject.repoId) ?? {};
    return {
      subject,
      source: `${owner}/${name}`.toLowerCase(),
      owner: owner.toLowerCase(),
    };
  });
}

/** What an operator does about an owner that waits after a restore. */
export const confirmHint = (owner: string) =>
  `this Hub was restored, and another Hub may serve ${owner} since. Once none does, run: main.js bind-source <configuration> confirm ${owner}`;

/** GitHub hides what a credential may not see, so the operator has to know. */
const unseenRegistry = ({ owner }: NamedSource) =>
  `GitHub showed no registry of ${owner}. It says the same of one that this Hub's token cannot see. If ${owner} has a registry, name it in the configuration: it then decides instead of this binding`;

/** What an operator does about an owner whose registry is not named any more. */
export const registryHint = (owner: string) =>
  `the bindings of ${owner} are in its registry. Name it in registries again, or move them back with: main.js bind-source <configuration> from-registry ${owner}`;

/** What an operator does about a source in which another Hub was seen. */
export const anotherHubHint = (owner: string, otherHub = "another Hub") =>
  `${otherHub} opened a pull request there. Two Hubs may be working on the same issues. Stop one of them, or end its binding. If this one stays, run: main.js bind-source <configuration> confirm ${owner}`;

export const bindHint = (source: string) =>
  `Run: main.js bind-source <configuration> bind ${source}`;

/** The owners whose bindings are in the store and wait to be confirmed. */
export const unconfirmedOwners = (
  config: SourcesConfig,
  storage: Pick<RecoveredHubStorage, "storedSource" | "fence">,
): readonly string[] => [
  ...new Set(
    namedSources(config)
      .filter(({ subject }) => {
        const stored = storage.storedSource(
          subject,
          storage.fence.recoveryEpoch,
        );
        return (
          !inNamedRegistry(config, subject) &&
          stored?.confirmed === false &&
          !stored.inRegistry
        );
      })
      .map(({ owner }) => owner),
  ),
];

/** A stopped Jira project with every piece of evidence that is kept of it. */
const shownStop = ({ projectKey, evidence, isFull }: StoppedProject) => ({
  project: projectKey,
  evidence,
  ...(isFull ? { mayBeMore: true } : {}),
});

/** What the running Hub knows of one source's binding. */
export interface KnownBinding {
  readonly isBound: boolean;
  readonly authorityGeneration: number;
  readonly trackerBinding?: TrackerBinding;
}

export function createSourceBindingCommands(options: SourceBindingOptions) {
  const { config, storage, instanceId, scope, onChange } = options;
  const sources = namedSources(config);
  const stored = ({ subject }: NamedSource) =>
    storage.storedSource(subject, storage.fence.recoveryEpoch);

  function requireStoreAnswers(named: NamedSource) {
    if (stored(named)?.inRegistry)
      throw new RefusedCommand(REGISTRY_REQUIRED, registryHint(named.owner));
  }

  function configured(name: string): NamedSource {
    const wanted = name.toLowerCase();
    const found = sources.find(({ source }) => source.toLowerCase() === wanted);
    if (!found)
      throw new RefusedCommand(
        "not-found",
        config.jira
          ? "the configuration names no such repository, team or project"
          : "the configuration names no such repository or team",
      );
    return found;
  }

  /** A configured source whose binding may be in the store. */
  function sourceOf(name: string): NamedSource {
    const found = configured(name);
    if (inNamedRegistry(config, found.subject))
      throw new RefusedCommand(
        "registry-in-use",
        `the configuration names a registry for ${found.owner}, so its bindings are changed there`,
      );
    requireStoreAnswers(found);
    return found;
  }

  /** Refuse to begin a second record of an owner that has a registry. */
  async function requireNoRegistry({ subject, owner }: NamedSource) {
    if (subject.kind === "tracker") return;
    const found = await options.keepsRegistry(subject.ownerId);
    if (found === false) return;
    const registry = `${owner}/${CONVENTION_REPOSITORY}`;
    if (found === true)
      throw new RefusedCommand(
        "registry-in-use",
        `${registry} holds the bindings of this owner, so they are changed there`,
      );
    if (isRefusal(found))
      throw new RefusedCommand(
        "registry-unread",
        `GitHub did not say whether ${registry} exists (${found.reason}). Nothing was changed. Try again`,
      );
  }

  const REFUSED: Readonly<
    Record<string, (named: NamedSource) => readonly [string, string]>
  > = {
    "person-required": (named) => {
      const stop = stopOf(named);
      if (stop) return [ANOTHER_HUB, stop.hint];
      const otherHub = stored(named)?.otherHub;
      return otherHub
        ? [ANOTHER_HUB, anotherHubHint(named.owner, otherHub)]
        : [UNCONFIRMED, confirmHint(named.owner)];
    },
    "stale-revision": ({ source }) => [
      "target-changed",
      `${source} was bound for another repository than the configuration maps it to now. Remove the binding, then bind it again`,
    ],
    "not-found": ({ source }) => ["not-bound", `${source} is not bound here`],
    "exclusive-target-conflict": ({ source }) => [
      "work-open",
      `an offer, an attempt or an unsettled effect of ${source} is still open. Let it end or give it back, then try again`,
    ],
  };

  /** What a store that takes in a registry's versions refuses by the same code. */
  const DISAGREES: typeof REFUSED = {
    ...REFUSED,
    "stale-revision": ({ owner }) => [
      "registry-disagrees",
      `the registry holds another history of a source of ${owner}. Nothing was changed`,
    ],
  };

  async function decided(
    named: NamedSource,
    decision: ReturnType<RecoveredHubStorage["bindSource"]>,
    refused = REFUSED,
  ) {
    const outcome = await decision;
    if (outcome.ok) return onChange();
    const [code, reason] = refused[outcome.code]?.(named) ?? [
      outcome.code,
      "the Hub could not record this now",
    ];
    throw new RefusedCommand(code, reason);
  }

  /** Each repository that the team's labels name, and whether a person
   * confirmed it. */
  const repositoriesOf = (
    { subject }: NamedSource,
    binding: TrackerBinding | undefined,
  ) =>
    subject.kind === "tracker"
      ? teamTargets(config, subject.trackerNamespace).map((repository) => ({
          repository: `${repository.owner}/${repository.name}`.toLowerCase(),
          confirmed: confirmsRepository(binding, targetOf(repository)),
        }))
      : [];

  const now = (named: NamedSource) => {
    const { record, giveBack } = stored(named) ?? {};
    const bound = record?.mode === "managed" ? "served" : "not-bound";
    return {
      source: named.source,
      state: giveBack ?? bound,
      authorityGeneration: record?.authorityGeneration,
      ...(isLabelled(named.subject)
        ? { repositories: repositoriesOf(named, record?.trackerBinding) }
        : {}),
    };
  };

  /** Where the answer about a source is written. */
  function placeOf(named: NamedSource, answer: ScopeAnswer): BindingPlace {
    if ("bindings" in answer && answer.bindings) return answer.bindings;
    if (inNamedRegistry(config, named.subject)) return "registry";
    return answer.kind === "unavailable" && !stored(named) ? "registry" : "hub";
  }

  const stateOf = (named: NamedSource, answer: ScopeAnswer) => {
    if (answer.kind === "unavailable") return answer.cause;
    // A registry decides alone, whatever the store still knows.
    const giveBack =
      placeOf(named, answer) === "hub" ? stored(named)?.giveBack : undefined;
    return giveBack ?? (answer.kind === "served" ? "served" : "not-bound");
  };

  const stopOf = (
    { subject }: NamedSource,
    stops = stoppedProjects(config, storage),
  ) =>
    subject.kind === "tracker"
      ? stops.find(
          ({ projectId }) =>
            projectId === subject.trackerNamespace &&
            sourceKindOf(subject.trackerInstanceId) === "jira",
        )
      : undefined;

  /** Evidence about a Jira project is said also while its site waits for the
   * operator after a restore. */
  function stoppedBy(
    named: NamedSource,
    isStopped: boolean,
    stops: readonly StoppedProject[],
  ) {
    const stop = stopOf(named, stops);
    if (stop) return { ...shownStop(stop), hint: stop.hint };
    return isStopped ? { otherHub: stored(named)?.otherHub } : {};
  }

  /** One line of `list`. */
  function listed(
    named: NamedSource,
    answer: ScopeAnswer,
    stops: readonly StoppedProject[],
  ) {
    const isStopped =
      answer.kind === "unavailable" && answer.cause === ANOTHER_HUB;
    return {
      source: named.source,
      state: stateOf(named, answer),
      bindings: placeOf(named, answer),
      ...stoppedBy(named, isStopped, stops),
      ...(isLabelled(named.subject)
        ? {
            repositories: repositoriesOf(
              named,
              "trackerBinding" in answer ? answer.trackerBinding : undefined,
            ),
          }
        : {}),
    };
  }

  const isLabelled = (subject: SourceSubject) =>
    subject.kind === "tracker" &&
    typeof config.linear?.teamRepositories?.[subject.trackerNamespace] ===
      "object";

  /** The repository that this command confirms for a team. A team whose issues
   * go to several takes one command for each, so that none is confirmed
   * without being named. */
  function confirmedNow(
    { subject, source }: NamedSource,
    repository: string | undefined,
  ) {
    const targets =
      subject.kind === "tracker"
        ? teamTargets(config, subject.trackerNamespace)
        : [];
    const nameOf = ({ owner, name }: (typeof targets)[number]) =>
      `${owner}/${name}`.toLowerCase();
    if (repository !== undefined) {
      const wanted = repository.toLowerCase();
      const found = targets.find((target) => nameOf(target) === wanted);
      if (found) return found;
      throw new RefusedCommand(
        "repository-not-mapped",
        subject.kind === "tracker"
          ? sourceKindOf(subject.trackerInstanceId) === "jira"
            ? `sources.jira.projects does not map ${source} to ${repository}. Nothing was changed`
            : `teamRepositories does not map ${source} to ${repository}. Nothing was changed`
          : config.jira
            ? "name a second repository only after a team or project"
            : "name a second repository only after a team",
      );
    }
    if (targets.length > 1)
      throw new RefusedCommand(
        "repository-required",
        `the issues of ${source} go to several repositories. Confirm each with a command of its own: ${targets
          .map((target) => `${bindHint(source)} ${nameOf(target)}`)
          .join(" ; ")}`,
      );
    return targets[0];
  }

  /** Bind the source, whoever had it before. */
  async function bindSource(
    named: NamedSource,
    actor: string,
    repository?: string,
  ) {
    const { subject } = named;
    const confirmed = confirmedNow(named, repository);
    const targetRepository = confirmed && targetOf(confirmed);
    // This Hub does not look the team up, so its ID stands for its name.
    const trackerBinding = targetRepository && {
      targetRepository,
      namespaceKey: named.source,
      namespaceName: named.source,
    };
    await decided(
      named,
      storage.bindSource({
        subject,
        instanceId,
        actor,
        trackerBinding,
        addsRepository: isLabelled(subject),
      }),
    );
  }

  return {
    ...createGiveBack({
      ...options,
      sourceOf,
      stored,
      now,
      decided,
      bind: bindSource,
    }),
    ...createRegistryMoves({
      ...options,
      sources,
      decided: (named, decision) => decided(named, decision, DISAGREES),
    }),
    async bind(name: string, actor: string, repository?: string) {
      const named = sourceOf(name);
      confirmedNow(named, repository);
      const isFirst = !stored(named);
      if (isFirst) await requireNoRegistry(named);
      const giveBack = stored(named)?.giveBack;
      if (giveBack)
        throw new RefusedCommand(
          giveBack,
          takeBackHint(named.source, giveBack),
        );
      await bindSource(named, actor, repository);
      return isFirst && named.subject.kind === "repository"
        ? { ...now(named), note: unseenRegistry(named) }
        : now(named);
    },
    async remove(name: string, actor: string) {
      const named = sourceOf(name);
      const { subject } = named;
      await decided(
        named,
        storage.removeSource({ subject, instanceId, actor }),
      );
      return now(named);
    },
    /** Who may work one source, and at which generation, wherever that is
     * written. */
    async read(name: string): Promise<KnownBinding> {
      const named = configured(name);
      const answer = await scope.check(named.subject);
      if (answer.kind === "unavailable")
        throw new RefusedCommand(
          answer.cause,
          `nobody can say now which Hub works ${named.source}. See bind-source <configuration> list`,
        );
      // The store's record also shows a team that waits because it is mapped to
      // another repository now. Of a registry only the answer is known here.
      const kept = inNamedRegistry(config, named.subject)
        ? undefined
        : stored(named)?.record;
      const known = kept ?? (answer.kind === "served" ? answer : undefined);
      return {
        isBound: kept ? kept.mode === "managed" : answer.kind === "served",
        authorityGeneration: known?.authorityGeneration ?? 0,
        ...(known?.trackerBinding
          ? { trackerBinding: known.trackerBinding }
          : {}),
      };
    },
    /** Who serves each configured source now, and where that is written. */
    async list() {
      const answers = await Promise.all(
        sources.map(async (named) => ({
          named,
          answer: await scope.check(named.subject),
        })),
      );
      // Read once: a site can have many projects with much evidence.
      const stops = stoppedProjects(config, storage);
      return answers.map(({ named, answer }) => listed(named, answer, stops));
    },
    async confirm(owner: string, actor: string) {
      const wanted = owner.toLowerCase();
      // While a registry is named, the store's bindings still need the word of the
      // operator before they can go there. The registry decides all the same.
      const held = sources.filter((named) => {
        const known = named.owner.toLowerCase() === wanted && stored(named);
        return (
          known && !(known.inRegistry && inNamedRegistry(config, named.subject))
        );
      });
      const [first] = held;
      if (!first)
        throw new RefusedCommand(
          "not-found",
          "this Hub keeps no bindings of such an owner",
        );
      requireStoreAnswers(first);
      let covered: EvidenceOf = () => undefined;
      await decided(
        first,
        storage.confirmSourceOwner(first.subject, actor, (evidenceOf) => {
          covered = evidenceOf;
        }),
      );
      const settled = stoppedProjects(config, storage, covered);
      return {
        owner: first.owner,
        sources: held
          .filter((named) => stored(named)?.record?.mode === "managed")
          .map(({ source }) => source),
        // What this word covers, for a last look at each piece.
        ...(settled.length ? { settled: settled.map(shownStop) } : {}),
      };
    },
  };
}

export type SourceBindingCommands = ReturnType<
  typeof createSourceBindingCommands
>;
