import { mergeabilityViews } from "../intake/base-mergeability.ts";
// Scope: connect the signed intake to the started Hub: the verifier and
// handlers of the webhooks listener, the governed readers of each source, and
// the schedule that keeps them current. Everything it writes goes through the
// recovered storage.
import { randomUUID } from "node:crypto";
import { createMemoryBreakerStore } from "../adapters/memory-breaker-store.ts";
import { conventionalBindings } from "../adapters/source-bindings/conventional-registry.ts";
import { GitHubRefStore } from "../adapters/source-bindings/github-ref-store.ts";
import {
  createGraphqlTransport,
  GRAPHQL_URL,
  type SourceName,
} from "../adapters/sources/graphql-transport.ts";
import { createDeliveryLog } from "../adapters/sources/delivery-log.ts";
import type { PullDiffReader } from "../adapters/sources/pull-diff.ts";
import type { Fetch, HttpOptions } from "../adapters/sources/http.ts";
import { createRegistryApi } from "../adapters/sources/registry-api.ts";
import {
  createRecoveredBreakerStore,
  type RecoveredOutboundOptions,
  recoveredBlocks,
} from "../adapters/recovered-outbound.ts";
import {
  type BudgetWait,
  createWindowBudget,
} from "../adapters/window-budget.ts";
import {
  type BreakerRegistry,
  createRegistry,
} from "../core/breaker-registry.ts";
import {
  createTimeTrust,
  type Deadline,
  type HubClock,
  startDeadline,
} from "../core/clock.ts";
import {
  expireProbeLease,
  type GovernedDependencies,
  type ProbeSend,
  runProbe,
} from "../core/governed-call.ts";
import type { VerifiedBinding } from "../core/source-bindings/binding.ts";
import { createSourceBindings } from "../core/source-bindings/service.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import type { ForgeReader } from "../effects/forge-reading.ts";
import type { GithubReader } from "../intake/github-reader.ts";
import { unread } from "../intake/read.ts";
import {
  configuredSource,
  type BindingScopeOptions,
  createBindingScope,
  createBoundScope,
  createStoreScope,
  ANOTHER_HUB,
  createGithubReader,
  type HubMark,
  subjectPartition,
  createInventoryScanner,
  createIssueLister,
  createPullLister,
  createLinearReader,
  createRepoIconStore,
  createSourceRefresher,
  createWebhookHandlers,
  createWebhookVerifier,
  type EnumeratedScan,
  faultKind,
  type IntakeDefect,
  type RepoIconStore,
  type SourceSchedule,
  type SourceScope,
  startSourceSchedule,
  type StoredScope,
} from "../intake/index.ts";
import {
  createLinearPickupLabel,
  createLinearStartCheck,
} from "../intake/linear-pickup-label.ts";
import { DEFAULT_HOLD_LABELS } from "@jig/protocol/hold-labels";
import { createLinearIssueLister } from "../intake/linear-listing.ts";
import { startDeliveryRepair } from "../intake/delivery-repair.ts";
import { targetNamespace } from "../intake/targets.ts";
import type { HubAuth, HubHandlers, WebhookSource } from "../server/types.ts";
import {
  type RecoveredHubStorage,
  repoPartition,
  type SourceTarget,
} from "../storage/index.ts";
import { pullItem } from "../storage/source-facts.ts";
import { byListedAuthor } from "./adoptions.ts";
import type { IssueSource } from "./issue-offers.ts";
import { Refusal } from "./failure.ts";
import {
  createSourceBindingCommands,
  type SourceBindingCommands,
} from "./source-binding-commands.ts";
import { sourceHealth } from "./source-health.ts";
import {
  byOwner,
  forgeByOwner,
  ownerKey,
  ownerKeys,
  readsOf,
  registryApis,
  releaseInventoryFor,
} from "./source-owners.ts";
import {
  configuredSubjects,
  GITHUB_FORGE,
  inNamedRegistry,
  readToken,
  type SourcesConfig,
  type SourceSecrets,
  targetRepositoryOf,
} from "./sources-config.ts";

import {
  deliveryBudgetKey,
  GITHUB_READS,
  githubBudgetLimits,
  githubSourceBudget,
  repositoryBudgetKey,
  reserveBudgetKey,
} from "./github-source-budget.ts";

export interface SourceIntakeOptions {
  readonly config: SourcesConfig;
  readonly secrets: SourceSecrets;
  readonly instanceId: string;
  readonly storage: RecoveredHubStorage;
  readonly clock: HubClock;
  readonly fetch: Fetch;
  readonly onDefect: (defect: IntakeDefect) => void;
  readonly onBudgetExhausted?: (wait: BudgetWait) => void;
  /** Told of a signed delivery of a kind the Hub does not use. */
  readonly onWebhookIgnored?: (source: WebhookSource, event: string) => void;
}

export interface SourceIntake {
  readonly webhook: NonNullable<HubAuth["webhook"]>;
  readonly handlers: NonNullable<HubHandlers["webhooks"]>;
  /** A connector reported a source: read soon what that left stale. */
  wake(): void;
  readonly lookAtMerge: (repo: string, pull: number, again: boolean) => void;
  confirmMissing(scan: EnumeratedScan): void;
  /** What a command needs to read one GitHub issue now. */
  readonly issues?: IssueSource;
  /** Reads a repository, when a GitHub source is configured. */
  readonly forge?: ForgeReader;
  readonly releases?: ((repo: string) => Promise<unknown>) | undefined;
  readonly followupThreads?: GithubReader["followupThreads"] | undefined;
  readonly workDiff?: PullDiffReader | undefined;
  /** The operator's commands on the bindings this Hub keeps itself. */
  readonly bindings: SourceBindingCommands;
  readonly budgetHealth: ReturnType<typeof githubSourceBudget>["health"];
  /** The held calls and the gaps of the sources of these repositories. */
  readonly sourceHealth: ReturnType<typeof sourceHealth>;
  /** Cached visual icons of configured GitHub repositories, for browser feeds. */
  readonly repoIcons?: RepoIconStore | undefined;
  /** Start reading. The listeners must be open, so nothing runs for a Hub
   * that could not start. */
  start(): AsyncDisposable;
}

type SafeCheck = (input: { deadline: Deadline }) => Promise<ProbeSend>;

export const KEYS = {
  registry: "source-registry",
  github: GITHUB_READS,
  deliveries: "github-deliveries",
  linear: "linear-reads",
  linearBackground: "linear-reads.background",
  linearDelivery: "linear-reads.delivery",
  linearPolling: "linear-reads.polling",
} as const;

function linearShares(linear: SourcesConfig["linear"]) {
  const limit = linear?.callsPerHour ?? 0;
  if (limit < 3)
    return { limit, background: limit, delivery: 0, polling: 0, offers: 0 };
  const tenth = Math.max(1, Math.floor(limit / 10));
  const delivery = linear?.webhookSecretFiles.length ? tenth : 0;
  const offers = linear?.pickupLabel ? tenth : 0;
  const polling = Math.min(
    limit - delivery - offers - 1,
    Math.max(1, Math.floor(limit / 5)),
  );
  return {
    limit,
    background: limit - delivery - offers - polling,
    delivery,
    polling,
    offers,
  };
}

const HOUR_MS = 3_600_000;
/** GitHub takes 5,000 requests an hour from one token. */
const REGISTRY_CALLS_PER_HOUR = 4_500;
/** What one verification of a source may send. It takes 14 requests with one
 * ruleset, and two more with each other one. */
const CALLS_PER_CHECK = 20;
const BINDING_REUSE_MS = 60_000;

/** How long a verified binding is reused: a minute, or longer when that many
 * sources would spend the registry's budget before the hour ends. A source that
 * moves to another Hub can be served here that much longer. */
const reuseFor = (sources: number) =>
  Math.max(
    BINDING_REUSE_MS,
    Math.ceil((sources * CALLS_PER_CHECK * HOUR_MS) / REGISTRY_CALLS_PER_HOUR),
  );
const PROBE_LEASE_MS = 15_000;
const BACKOFF = { baseMs: 30_000, capMs: 900_000 } as const;
const TIME_TRUST = { acceptedSkewMs: 5_000, settleMs: 60_000 } as const;

/** The breaker keys of the configured sources, each with the safe check the
 * operator declares. Refused here, a wrong entry stops a start before it fences
 * the running Hub: `readConfig` asks this first. */
export function breakerRegistry(config: SourcesConfig): BreakerRegistry {
  const declared = new Map(
    (config.breakers ?? []).map(({ key, safeCheck }) => [key, safeCheck]),
  );
  const entry = (key: string, destination: string) => ({
    key,
    scopeId: key,
    destination,
    safeCheck: declared.get(key) ?? true,
    backoff: BACKOFF,
    probeLeaseMs: PROBE_LEASE_MS,
  });
  const perOwner = (base: string, destination: string) =>
    ownerKeys(config, base).map((key) => entry(key, destination));
  const registry = createRegistry([
    ...perOwner(KEYS.registry, "https://api.github.com"),
    ...perOwner(KEYS.github, GRAPHQL_URL.github),
    entry(KEYS.deliveries, "https://api.github.com/app/hook/deliveries"),
    entry(KEYS.linear, GRAPHQL_URL.linear),
  ]);
  if (!registry.ok) throw new Refusal("invalid-configuration", registry);
  for (const key of declared.keys())
    if (registry.value.get(key) === undefined)
      throw new Refusal(
        "invalid-configuration",
        undefined,
        "sources.breakers names a key this Hub does not register",
      );
  return registry.value;
}

/** The breaker and the budget of every source. A running Hub keeps both in its
 * storage. The checks before a restore have no storage yet, so theirs end with
 * the process. */
export function governance({
  config,
  clock,
  kept,
  onBudgetExhausted,
}: Pick<SourceIntakeOptions, "config" | "clock" | "onBudgetExhausted"> & {
  readonly kept?: Pick<RecoveredOutboundOptions, "storage" | "onFault">;
}): GovernedDependencies {
  const registry = breakerRegistry(config);
  const trust = createTimeTrust(clock, TIME_TRUST);
  const outbound = kept && { ...kept, clock, registry };
  const github = githubBudgetLimits(config);
  const { limit, background, delivery, polling, offers } = linearShares(
    config.linear,
  );
  const parent = { key: KEYS.linear, limit };
  const reserved = delivery + offers;
  const shared = reserved
    ? { ...parent, reserve: { key: KEYS.linearDelivery, limit: reserved } }
    : parent;
  const parents = new Map(github.parents)
    .set(KEYS.linearBackground, shared)
    .set(KEYS.linearDelivery, parent)
    .set(KEYS.linearPolling, shared);
  return {
    clock,
    trust,
    registry,
    store: outbound
      ? createRecoveredBreakerStore(outbound)
      : createMemoryBreakerStore({ recoveryEpoch: 0 }),
    budget: createWindowBudget({
      ...(outbound ? { grant: recoveredBlocks(outbound, parents) } : {}),
      ...(onBudgetExhausted ? { onExhausted: onBudgetExhausted } : {}),
      clock,
      trust,
      perHour: {
        ...Object.fromEntries(
          ownerKeys(config, KEYS.registry).map((key) => [
            key,
            REGISTRY_CALLS_PER_HOUR,
          ]),
        ),
        ...github.limits,
        [KEYS.deliveries]: 600,
        [KEYS.linear]: limit,
        [KEYS.linearBackground]: background,
        [KEYS.linearDelivery]: delivery,
        [KEYS.linearPolling]: polling,
      },
    }),
  };
}

type ApiOf = (
  ownerId: string,
) => ConstructorParameters<typeof GitHubRefStore>[0]["api"];

/** The registries the operator named, for a program that reads or writes them. */
export const namedRegistries = (
  { registries, checkpointKeys }: SourcesConfig,
  apiOf: ApiOf,
  nowMs: () => number,
) =>
  registries.map((registry) =>
    createSourceBindings({
      store: new GitHubRefStore({
        api: apiOf(registry.location.ownerId),
        registry,
        nowMs,
      }),
      location: registry.location,
      nowMs,
      checkpointKeys: keysOf(checkpointKeys, registry.location.ownerId),
    }),
  );

const keysOf = (keys: SourcesConfig["checkpointKeys"], owner: string) =>
  keys
    .filter(({ ownerId }) => ownerId === owner)
    .map(({ keyId, publicKey }) => ({ keyId, publicKey }));

/** The registries that can bind a configured source: those the operator named,
 * and the conventional one of every other repository owner, by the owner's ID. */
export function registriesOf(
  config: SourcesConfig,
  apiOf: ApiOf,
  nowMs: () => number,
) {
  const { registries, github, checkpointKeys } = config;
  const named = namedRegistries(config, apiOf, nowMs);
  const covered = new Set(registries.map(({ location }) => location.ownerId));
  const owners = new Map(
    (github?.repositories ?? [])
      .filter(({ ownerId }) => !covered.has(ownerId))
      .map(({ ownerId, owner }) => [ownerId, owner]),
  );
  const conventional = new Map(
    [...owners].map(([ownerId, owner]) => [
      ownerId,
      conventionalBindings({
        api: apiOf(ownerId),
        owner,
        ownerId,
        nowMs,
        checkpointKeys: keysOf(checkpointKeys, ownerId),
      }),
    ]),
  );
  return { named, conventional };
}

/** Which Hub each configured source is bound to: what a registry says, or this
 * Hub's own store for an owner whose bindings are there. */
export function sourceScope({
  config,
  registries: { named, conventional },
  priorityRegistries,
  instanceId,
  stored,
  nowMs,
  reuseMs,
  onVerified,
}: {
  readonly config: SourcesConfig;
  readonly registries: ReturnType<typeof registriesOf>;
  readonly priorityRegistries?: ReturnType<typeof registriesOf>;
  readonly instanceId: string;
  readonly stored: StoredScope;
  readonly nowMs: () => number;
  readonly reuseMs?: number;
  readonly onVerified?: BindingScopeOptions["onVerified"];
}): SourceScope {
  return createStoreScope({
    stored: (subject) =>
      inNamedRegistry(config, subject) ? undefined : stored(subject),
    instanceId,
    registry: createBindingScope({
      registries: [...named, ...conventional.values()],
      ...(priorityRegistries
        ? {
            priorityRegistries: [
              ...priorityRegistries.named,
              ...priorityRegistries.conventional.values(),
            ],
          }
        : {}),
      instanceId,
      ...(reuseMs === undefined ? {} : { reuse: { forMs: reuseMs, nowMs } }),
      ...(onVerified ? { onVerified } : {}),
    }),
  });
}

function mappedLinearSource(
  github: SourcesConfig["github"],
  linear: SourcesConfig["linear"],
) {
  if (!github || !linear?.teamRepositories) return undefined;
  const teams = Object.entries(linear.teamRepositories).flatMap(
    ([teamId, repositoryId]) => {
      const matched = github.repositories.find(
        (known) => known.repositoryId === repositoryId,
      );
      return matched ? [{ teamId, repository: matched }] : [];
    },
  );
  return teams.length > 0
    ? {
        organizationId: linear.organizationId,
        teams,
        pickupLabel: linear.pickupLabel,
      }
    : undefined;
}

function buildLinearSource(
  source: {
    governed: GovernedDependencies;
    key: string;
    scope: ReturnType<typeof createBoundScope>;
    transport: ReturnType<typeof createGraphqlTransport>["send"];
    write: ReturnType<typeof createGraphqlTransport>["write"];
    quotaResetAtMs: ReturnType<typeof createGraphqlTransport>["quotaResetAtMs"];
    requestId: typeof randomUUID;
  },
  github: SourcesConfig["github"],
  linear: NonNullable<SourcesConfig["linear"]>,
) {
  const teamRepositories = new Map(
    Object.entries(linear.teamRepositories ?? {}),
  );
  const { limit, background, delivery, polling } = linearShares(linear);
  const reader = createLinearReader({
    ...source,
    ...(background < limit
      ? { backgroundBudgetKey: KEYS.linearBackground }
      : {}),
    ...(polling > 0 ? { pollingBudgetKey: KEYS.linearPolling } : {}),
    ...(delivery > 0 ? { deliveryBudgetKey: KEYS.linearDelivery } : {}),
    organizationId: linear.organizationId,
    ...(teamRepositories.size > 0 ? { teamRepositories } : {}),
    ...(github
      ? {
          forge: {
            forgeId: GITHUB_FORGE,
            webOrigin: "https://github.com",
            repositories: github.repositories,
          },
        }
      : {}),
  });
  const mapping = mappedLinearSource(github, linear);
  const labelIssue = linear.pickupLabel
    ? createLinearPickupLabel(source, linear.organizationId, linear.pickupLabel)
    : undefined;
  const issues = mapping && {
    ...mapping,
    startOf: createLinearStartCheck(source, linear.organizationId),
    ...(labelIssue ? { labelIssue } : {}),
  };
  return { reader, issues };
}

function optionalRepoIconStore(
  github: SourcesConfig["github"],
  githubReader: Parameters<typeof createRepoIconStore>[0]["reader"] | undefined,
  nowMs: () => number,
): RepoIconStore | undefined {
  return github && githubReader
    ? createRepoIconStore({
        repositories: github.repositories,
        reader: githubReader,
        nowMs,
      })
    : undefined;
}

function connectWorkDiff(
  config: SourcesConfig,
  http: HttpOptions,
  governed: GovernedDependencies,
  githubBudget: ReturnType<typeof githubSourceBudget>,
): PullDiffReader {
  const repositories = new Map(
    config.github?.repositories.map(({ repositoryId, ownerId }) => [
      repositoryId,
      ownerId,
    ]),
  );
  return async (pull, signal) => {
    const { repositoryId } = pull;
    const ownerId = repositories.get(repositoryId);
    if (!ownerId) return undefined;
    const key = ownerKey(config, KEYS.github, ownerId);
    const { pullDiff } = createRegistryApi({
      ...http,
      ...githubBudget.http(ownerId),
      governed,
      key,
      budgetKey: repositoryBudgetKey(key, repositoryId),
      token: readsOf(config, ownerId),
    });
    return pullDiff(pull, { signal, deadlineAt: http.clock.wallMs() + 4_000 });
  };
}

export function connectSources(options: SourceIntakeOptions): SourceIntake {
  const { config, secrets, instanceId, storage, clock, onDefect } = options;
  const isByListedAuthor = byListedAuthor(config.github, storage);
  const nowMs = clock.wallMs;
  const githubBudget = githubSourceBudget(config, clock.wallMs);
  const { probes, limits } = githubBudgetLimits(config);
  const governed = governance({
    ...options,
    onBudgetExhausted(wait) {
      githubBudget.exhausted(wait);
      options.onBudgetExhausted?.(wait);
    },
    kept: {
      storage,
      onFault: (key, code) =>
        onDefect({
          stage: "refresh",
          partition: "work",
          cause: `${code === "invalid-database" ? "outbound-record-damaged" : "outbound-storage-failed"}: ${key}`,
        }),
    },
  });
  // A verification has no signal of its own, so a stop ends every request here.
  const stopping = new AbortController();
  const http: HttpOptions = {
    fetch: options.fetch,
    stopping: stopping.signal,
    clock,
    budget: governed.budget,
    store: governed.store,
    requestId: randomUUID,
  };
  const registryFor = (priority: boolean) =>
    registryApis(config, KEYS.registry, (owner) => {
      const ownerId = owner.key.slice(KEYS.registry.length + 1);
      // One check takes a dozen requests or more, so the registry's own
      // allowance pays for it. The reserve would be gone within the hour.
      return createRegistryApi({
        ...http,
        ...githubBudget.http(ownerId),
        governed,
        ...owner,
        priority,
      });
    });
  const registry = registryFor(false);
  const priorityRegistry = registryFor(true);
  const registries = registriesOf(
    config,
    (ownerId) => registry(ownerId).api,
    nowMs,
  );
  const priorityRegistries = registriesOf(
    config,
    (ownerId) => priorityRegistry(ownerId).api,
    nowMs,
  );
  const sources = configuredSubjects(config).map((subject) =>
    configuredSource(subject, targetRepositoryOf(config, subject)),
  );
  const storedHere = (subject: SourceSubject) =>
    storage.storedSource(subject, storage.fence.recoveryEpoch);
  /** The store has to know when a named registry has gone its own way. One that
   * never bound the owner has nothing to note, so no answer waits for a write. */
  const noteRegistry = async (binding: VerifiedBinding) =>
    !inNamedRegistry(config, binding.subject) ||
    !storedHere(binding.subject) ||
    (await storage.noteRegistry(binding)).ok;
  const scope = createBoundScope({
    scope: sourceScope({
      config,
      registries,
      priorityRegistries,
      instanceId,
      stored: storedHere,
      nowMs,
      reuseMs: reuseFor(sources.length),
      onVerified: noteRegistry,
    }),
    sources,
    storage,
  });
  const checks: [key: string, check: SafeCheck][] = registry
    .made()
    .map(([key, { probe }]) => [key, probe]);
  const source = (
    name: SourceName,
    key: string,
    token: () => string | undefined,
    ownerId?: string,
  ) => {
    const transport = createGraphqlTransport({
      ...http,
      ...(ownerId === undefined ? {} : githubBudget.http(ownerId)),
      source: name,
      key,
      token,
    });
    checks.push([key, transport.probe]);
    return {
      governed,
      key,
      scope,
      transport: transport.send,
      write: transport.write,
      quotaResetAtMs: transport.quotaResetAtMs,
      requestId: randomUUID,
    };
  };
  /** Another Hub's pull request stops a source that only this store binds. */
  async function noteHub(mark: HubMark) {
    if (mark.instanceId === instanceId || inNamedRegistry(config, mark.subject))
      return;
    const noted = await storage.noteOtherHub(mark);
    // The read fails with it. Nothing of the pull request is stored, and the
    // next delivery or hourly reading asks for it again.
    if (!noted.ok) throw new Refusal("storage-unavailable", noted);
    if (!noted.changed) return;
    onDefect({
      stage: "scope",
      partition: subjectPartition(mark.subject),
      cause: ANOTHER_HUB,
    });
  }
  const { github, linear } = config;
  /** Until when an issue whose pickup or hold label changed is read ahead. */
  const relabelled = new Map<string, number>();
  const keyOf = ({ partition, target }: SourceTarget) =>
    JSON.stringify([partition, target]);
  function noteLabel(target: SourceTarget, label: string) {
    const repoId = targetNamespace(target);
    const holds = repoId ? storage.repoHoldLabels(repoId) : DEFAULT_HOLD_LABELS;
    if (
      label !== github?.pickupLabel &&
      holds !== null &&
      !holds.includes(label)
    )
      return;
    for (const [key, untilMs] of relabelled)
      if (untilMs <= nowMs()) relabelled.delete(key);
    relabelled.set(keyOf(target), nowMs() + HOUR_MS);
  }
  const githubReader: GithubReader | undefined =
    github &&
    byOwner(
      new Map(
        github.owners.map(({ ownerId }) => {
          const key = ownerKey(config, KEYS.github, ownerId);
          const delivery = deliveryBudgetKey(key);
          return [
            ownerId,
            createGithubReader({
              ...source("github", key, readsOf(config, ownerId), ownerId),
              ...(limits[delivery] ? { deliveryBudgetKey: delivery } : {}),
              budgetFor: (id, priority) =>
                priority ? reserveBudgetKey(key) : repositoryBudgetKey(key, id),
              forgeId: GITHUB_FORGE,
              repositories: github.repositories.filter(
                (repository) => repository.ownerId === ownerId,
              ),
              comparisonFiles: true,
              tracksReadiness: (repo, number) =>
                storage.tracksPullReadiness(repo, number),
              isTakenOver: (workId) =>
                storage.isTakenOver(workId) || isByListedAuthor(workId),
              relabelled: (target) =>
                (relabelled.get(keyOf(target)) ?? 0) > nowMs(),
              onManagedReviewer: async (id, base, observedAtMs) => {
                const configured = github.repositories.find(
                  ({ repositoryId }) => repositoryId === id,
                )?.baseBranch;
                if (configured !== undefined && configured !== base.baseBranch)
                  return;
                if (base.reviewerPolicy !== undefined)
                  await storage.recordReviewerBase(
                    GITHUB_FORGE,
                    id,
                    base.baseBranch,
                    base.reviewerPolicy,
                    observedAtMs,
                  );
              },
              onHubMark: noteHub,
              readEpicChildFacts: (...args) =>
                githubReader?.readEpicChildFacts(...args) ??
                Promise.resolve(unread("outside-scope")),
            }),
          ];
        }),
      ),
      github.repositories,
    );
  const { reader: linearReader, issues: linearIssues } = linear
    ? buildLinearSource(
        source("linear", KEYS.linear, () => {
          try {
            return readToken(linear.tokenFile, 0o600);
          } catch (error) {
            onDefect({
              stage: "read",
              partition: "work",
              cause: faultKind(error),
            });
            return undefined;
          }
        }),
        github,
        linear,
      )
    : {};
  const readers = [
    ...(githubReader ? [githubReader] : []),
    ...(linearReader ? [linearReader] : []),
  ];
  const notice = { storage, nowMs, onDefect };
  const refresher = createSourceRefresher({ ...notice, readers });
  const scanner = createInventoryScanner({
    ...notice,
    readers,
    scope,
    refresher,
  });

  const lister =
    githubReader &&
    createIssueLister({
      ...notice,
      forgeId: GITHUB_FORGE,
      reader: githubReader,
      refresher,
    });

  const linearLister =
    linear &&
    linearReader &&
    createLinearIssueLister({
      ...notice,
      organizationId: linear.organizationId,
      reader: linearReader,
      refresher,
      pickupLabel: linear.pickupLabel,
      repositoryFor: (teamId) => linear.teamRepositories?.[teamId] ?? null,
    });

  const pulls =
    github &&
    githubReader &&
    createPullLister({
      ...notice,
      refresher,
      reader: githubReader,
      targets(repositoryId) {
        const repository = github.repositories.find(
          (repo) => repo.repositoryId === repositoryId,
        );
        return repository
          ? storage.capturePullsToRead(
              repoPartition(GITHUB_FORGE, repositoryId),
              `${repository.owner}/${repository.name}`,
              nowMs(),
              repository.takeOverAuthors,
            )
          : [];
      },
    });

  const repoIcons = optionalRepoIconStore(github, githubReader, nowMs);

  const appToken = secrets.githubAppToken;
  const app = github?.app;
  const repository = sources.find(
    ({ subject }) => subject.kind === "repository",
  );
  const deliveryLog =
    appToken &&
    createDeliveryLog({
      ...http,
      governed,
      key: KEYS.deliveries,
      token: () => appToken(nowMs()),
    });
  if (deliveryLog) checks.push([KEYS.deliveries, deliveryLog.probe]);

  function repair() {
    if (!app || !deliveryLog || repository?.subject.kind !== "repository")
      return undefined;
    const { subject, scans } = repository;
    const key = `${app.id}:${subject.repoId}`;
    const refreshed = new Set<string>();
    let nextScan = 0;
    return startDeliveryRepair({
      clock,
      log: deliveryLog,
      repositoryId: subject.repoId,
      serving: () => storage.serving() && !storage.quarantine().active,
      ready: async () => (await scope.check(subject)).kind === "served",
      through: () => storage.deliveryRepairThrough(key),
      advance: (through) => storage.recordDeliveryRepairThrough(key, through),
      lastAttempt: (guid) => storage.deliveryAttempt(key, guid),
      async reserveAttempt(guid) {
        const decision = await storage.reserveDeliveryAttempt(key, guid);
        return decision.ok && decision.changed;
      },
      async scanRepository(signal) {
        for (const target of scans.slice(nextScan)) {
          if (
            (await scanner.scan({ ...target, signal, refreshOpen: refreshed }))
              .kind !== "completed"
          )
            return false;
          nextScan += 1;
        }
        nextScan = 0;
        refreshed.clear();
        return true;
      },
      onDefect,
    });
  }

  /** A held dependency is asked one cheap question once its wait is over. */
  async function recover(signal: AbortSignal): Promise<void> {
    const { coordinatorFenceToken } = storage.fence;
    for (const [key, send] of checks) {
      if (signal.aborted) return;
      await expireProbeLease(
        governed,
        key,
        startDeadline(clock, { allowancesMs: [PROBE_LEASE_MS], signal }),
      );
      await runProbe(governed, {
        key,
        owner: instanceId,
        requestId: randomUUID(),
        coordinatorFence: coordinatorFenceToken,
        currentFence: () => (storage.serving() ? coordinatorFenceToken : -1),
        cost: 1,
        budgetKey: probes.get(key),
        signal,
        send,
      });
    }
  }

  const mergeViews = mergeabilityViews();
  const mergeRepositories = new Map(
    github?.repositories.map((repo) => [
      `${repo.owner}/${repo.name}`.toLowerCase(),
      repo.repositoryId,
    ]),
  );
  let schedule: SourceSchedule | undefined;
  const intake = createWebhookHandlers({
    ...notice,
    scope,
    forgeId: GITHUB_FORGE,
    ...(linear ? { linear } : {}),
    onLabel: noteLabel,
    onIgnored: options.onWebhookIgnored,
  });
  return {
    webhook: createWebhookVerifier({ secrets, nowMs }),
    budgetHealth: githubBudget.health,
    sourceHealth: sourceHealth({
      config,
      registry: governed.registry,
      storage,
      perOwner: [KEYS.registry, KEYS.github],
      linear: KEYS.linear,
      sources,
      short: () => schedule?.short() ?? [],
      nowMs,
    }),
    repoIcons,
    workDiff: connectWorkDiff(config, http, governed, githubBudget),
    releases: releaseInventoryFor(
      githubReader,
      github?.repositories,
      stopping.signal,
    ),
    followupThreads: githubReader?.followupThreads,
    ...(github === undefined
      ? {}
      : {
          forge: forgeByOwner(
            github.repositories,
            (ownerId) =>
              createRegistryApi({
                ...http,
                ...githubBudget.http(ownerId),
                governed,
                priority: true,
                key: ownerKey(config, KEYS.github, ownerId),
                budgetKey: reserveBudgetKey(
                  ownerKey(config, KEYS.github, ownerId),
                ),
                token: readsOf(config, ownerId),
              }).api,
          ),
        }),
    handlers: {
      async github(request) {
        const reply = await intake.github(request);
        schedule?.wake();
        return reply;
      },
      async linear(request) {
        const reply = await intake.linear(request);
        schedule?.wake();
        return reply;
      },
    },
    wake: () => schedule?.wake(),
    lookAtMerge(repo, pull, again) {
      const repositoryId = mergeRepositories.get(repo.toLowerCase());
      if (!repositoryId) return;
      mergeViews.note(repositoryId, pull, nowMs(), again);
      if (again) {
        const partition = repoPartition(GITHUB_FORGE, repositoryId);
        void refresher
          .refresh({ partition, target: pullItem(pull) }, undefined, "repair")
          .catch((error) =>
            onDefect({ stage: "refresh", partition, cause: faultKind(error) }),
          );
      }
    },
    bindings: createSourceBindingCommands({
      config,
      storage,
      instanceId,
      scope,
      keepsRegistry: async (ownerId) =>
        (await registries.conventional.get(ownerId)?.shown()) ?? false,
      registryOf: (subject) =>
        priorityRegistries.named.find((registry) => registry.covers(subject)),
      onChange: () => schedule?.rebind(),
      nowMs,
    }),
    confirmMissing: (scan) => schedule?.confirmMissing(scan),
    ...(github && githubReader
      ? {
          issues: {
            forgeId: GITHUB_FORGE,
            repositories: github.repositories,
            scope,
            refresher,
            reader: githubReader,
            pickupLabel: github.pickupLabel,
            ...(linearIssues ? { linear: linearIssues } : {}),
          },
        }
      : {}),
    start() {
      schedule = startSourceSchedule({
        ...notice,
        clock,
        sources,
        scope,
        refresher,
        scanner,
        ...(lister ? { lister } : {}),
        ...(linearLister ? { linearLister } : {}),
        ...(pulls ? { pulls } : {}),
        ...(githubReader
          ? {
              mergeability: {
                storage,
                reader: githubReader,
                clock,
                onDefect,
                views: mergeViews,
              },
            }
          : {}),
        icons: repoIcons?.lister,
        recover,
      });
      const started = schedule;
      const repairing = repair();
      return {
        async [Symbol.asyncDispose]() {
          stopping.abort();
          await Promise.all([
            started[Symbol.asyncDispose](),
            repairing?.[Symbol.asyncDispose](),
          ]);
        },
      };
    },
  };
}
