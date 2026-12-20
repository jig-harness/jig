// Scope: connect the signed intake to the started Hub: the verifier and
// handlers of the webhooks listener, the governed readers of each source, and
// the schedule that keeps them current. Everything it writes goes through the
// recovered storage.
import { randomUUID } from "node:crypto";
import { createMemoryBreakerStore } from "../adapters/memory-breaker-store.ts";
import { conventionalBindings } from "../adapters/source-bindings/conventional-registry.ts";
import { GitHubRefStore } from "../adapters/source-bindings/github-ref-store.ts";
import { createGithubDeliveryLog } from "../adapters/sources/delivery-log.ts";
import {
  createGraphqlTransport,
  GRAPHQL_URL,
  type SourceName,
} from "../adapters/sources/graphql-transport.ts";
import type { Fetch, HttpOptions } from "../adapters/sources/http.ts";
import { createRegistryApi } from "../adapters/sources/registry-api.ts";
import { createWindowBudget } from "../adapters/window-budget.ts";
import { createRegistry } from "../core/breaker-registry.ts";
import {
  createTimeTrust,
  type Deadline,
  type HubClock,
} from "../core/clock.ts";
import {
  expireProbeLease,
  type GovernedDependencies,
  type ProbeSend,
  runProbe,
} from "../core/governed-call.ts";
import { createSourceBindings } from "../core/source-bindings/service.ts";
import {
  configuredSource,
  createBindingScope,
  createBoundScope,
  createDeliveryRepair,
  createGithubReader,
  createInventoryScanner,
  createLinearReader,
  createSourceRefresher,
  createWebhookHandlers,
  createWebhookVerifier,
  type IntakeDefect,
  type SourceSchedule,
  startSourceSchedule,
} from "../intake/index.ts";
import type { HubAuth, HubHandlers } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { Refusal } from "./failure.ts";
import {
  configuredSubjects,
  GITHUB_FORGE,
  readToken,
  type SourcesConfig,
  type SourceSecrets,
} from "./sources-config.ts";

export interface SourceIntakeOptions {
  readonly config: SourcesConfig;
  readonly secrets: SourceSecrets;
  readonly instanceId: string;
  readonly storage: RecoveredHubStorage;
  readonly clock: HubClock;
  readonly fetch: Fetch;
  readonly onDefect: (defect: IntakeDefect) => void;
}

export interface SourceIntake {
  readonly webhook: NonNullable<HubAuth["webhook"]>;
  readonly handlers: NonNullable<HubHandlers["webhooks"]>;
  /** Notify the schedule that a GitHub delivery was transiently refused so the
   * delivery-log repair runs soon. */
  notifyGithubRefusal(): void;
  /** Start reading. The listeners must be open, so nothing runs for a Hub
   * that could not start. */
  start(): AsyncDisposable;
}

type SafeCheck = (input: { deadline: Deadline }) => Promise<ProbeSend>;

const KEYS = {
  registry: "source-registry",
  github: "github-reads",
  githubDeliveries: "github-deliveries",
  linear: "linear-reads",
} as const;

const HOUR_MS = 3_600_000;
/** GitHub takes 5,000 requests an hour from one token. */
const REGISTRY_CALLS_PER_HOUR = 4_500;
/** Hourly outbound call budget for GitHub App delivery-log repair. */
const DELIVERY_LOG_CALLS_PER_HOUR = 600;
/** What one verification of a source may send. It takes 14 requests with one
 * ruleset, and two more with each other one. */
const CALLS_PER_CHECK = 20;
const BINDING_REUSE_MS = 60_000;
/** How long an unbound (`outside`) verification is reused: short enough that a
 * newly bound source is accepted within seconds and the five-minute background
 * recheck always asks the registry again, even at 100 sources. */
const UNBOUND_REUSE_MS = 5_000;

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

function governance({
  config,
  clock,
  storage,
}: SourceIntakeOptions): GovernedDependencies {
  const entry = (key: string, destination: string) => ({
    key,
    scopeId: key,
    destination,
    safeCheck: true,
    backoff: BACKOFF,
    probeLeaseMs: PROBE_LEASE_MS,
  });
  const registry = createRegistry([
    entry(KEYS.registry, "https://api.github.com"),
    entry(KEYS.github, GRAPHQL_URL.github),
    entry(KEYS.githubDeliveries, "https://api.github.com"),
    entry(KEYS.linear, GRAPHQL_URL.linear),
  ]);
  if (!registry.ok) throw new Refusal("invalid-configuration", registry);
  const trust = createTimeTrust(clock, TIME_TRUST);
  return {
    clock,
    trust,
    registry: registry.value,
    store: createMemoryBreakerStore({
      recoveryEpoch: storage.fence.recoveryEpoch,
    }),
    budget: createWindowBudget({
      clock,
      trust,
      perHour: {
        [KEYS.registry]: REGISTRY_CALLS_PER_HOUR,
        [KEYS.github]: config.github?.callsPerHour ?? 0,
        [KEYS.githubDeliveries]:
          config.github === undefined ? 0 : DELIVERY_LOG_CALLS_PER_HOUR,
        [KEYS.linear]: config.linear?.callsPerHour ?? 0,
      },
    }),
  };
}

/** The registries that can bind a configured source: those the operator named,
 * and the conventional one of every other repository owner. */
function bindings(
  { registries, github, checkpointKeys }: SourcesConfig,
  api: ConstructorParameters<typeof GitHubRefStore>[0]["api"],
  nowMs: () => number,
) {
  const keysOf = (owner: string) =>
    checkpointKeys
      .filter(({ ownerId }) => ownerId === owner)
      .map(({ keyId, publicKey }) => ({ keyId, publicKey }));
  const named = registries.map((registry) =>
    createSourceBindings({
      store: new GitHubRefStore({ api, registry, nowMs }),
      location: registry.location,
      nowMs,
      checkpointKeys: keysOf(registry.location.ownerId),
    }),
  );
  const covered = new Set(registries.map(({ location }) => location.ownerId));
  const owners = new Map(
    (github?.repositories ?? [])
      .filter(({ ownerId }) => !covered.has(ownerId))
      .map(({ ownerId, owner }) => [ownerId, owner]),
  );
  return [
    ...named,
    ...[...owners].map(([ownerId, owner]) =>
      conventionalBindings({
        api,
        owner,
        ownerId,
        nowMs,
        checkpointKeys: keysOf(ownerId),
      }),
    ),
  ];
}

export function connectSources(options: SourceIntakeOptions): SourceIntake {
  const { config, secrets, instanceId, storage, clock, onDefect } = options;
  const nowMs = clock.wallMs;
  const governed = governance(options);
  // A verification has no signal of its own, so a stop ends every request here.
  const stopping = new AbortController();
  const http: HttpOptions = {
    fetch: (url, init) =>
      options.fetch(url, {
        ...init,
        signal: AbortSignal.any([
          stopping.signal,
          ...(init.signal ? [init.signal] : []),
        ]),
      }),
    clock,
    budget: governed.budget,
    requestId: randomUUID,
  };
  const registry = createRegistryApi({
    ...http,
    governed,
    key: KEYS.registry,
    token: () => readToken(config.registryTokenFile),
  });
  const sources = configuredSubjects(config).map(configuredSource);
  const scope = createBoundScope({
    scope: createBindingScope({
      registries: bindings(config, registry.api, nowMs),
      instanceId,
      reuse: {
        forMs: reuseFor(sources.length),
        outsideForMs: UNBOUND_REUSE_MS,
        outsideMaxForMs: 300_000,
        nowMs,
      },
    }),
    sources,
    storage,
  });
  const checks: [key: string, check: SafeCheck][] = [
    [KEYS.registry, registry.probe],
  ];
  const source = (name: SourceName, tokenFile: string) => {
    const key = KEYS[name];
    const transport = createGraphqlTransport({
      ...http,
      source: name,
      key,
      token: () => readToken(tokenFile),
    });
    checks.push([key, transport.probe]);
    return {
      governed,
      key,
      scope,
      transport: transport.send,
      requestId: randomUUID,
    };
  };
  const { github, linear } = config;
  const readers = [
    ...(github === undefined
      ? []
      : [
          createGithubReader({
            ...source("github", github.tokenFile),
            forgeId: GITHUB_FORGE,
            repositories: github.repositories,
          }),
        ]),
    ...(linear === undefined
      ? []
      : [
          createLinearReader({
            ...source("linear", linear.tokenFile),
            organizationId: linear.organizationId,
            ...(github === undefined
              ? {}
              : {
                  forge: {
                    forgeId: GITHUB_FORGE,
                    webOrigin: "https://github.com",
                    repositories: github.repositories,
                  },
                }),
          }),
        ]),
  ];
  const notice = { storage, nowMs, onDefect };
  const repair =
    github === undefined
      ? undefined
      : (() => {
          const deliveryLog = createGithubDeliveryLog({
            ...http,
            governed,
            key: KEYS.githubDeliveries,
            token: () => readToken(github.appTokenFile ?? github.tokenFile),
          });
          checks.push([KEYS.githubDeliveries, deliveryLog.probe]);
          return createDeliveryRepair({
            forgeId: GITHUB_FORGE,
            log: deliveryLog,
            storage,
            canAccept: () =>
              storage.serving() && !(storage.quarantine?.().active ?? false),
            repositoryIds: new Set(
              github.repositories.map(({ repositoryId }) => repositoryId),
            ),
            nowMs,
            onDefect,
          });
        })();
  const refresher = createSourceRefresher({ ...notice, readers });
  const scanner = createInventoryScanner({
    ...notice,
    readers,
    scope,
    refresher,
  });

  /** A held dependency is asked one cheap question once its wait is over. */
  async function recover(signal: AbortSignal): Promise<void> {
    const { coordinatorFenceToken } = storage.fence;
    for (const [key, send] of checks) {
      await expireProbeLease(governed, key);
      await runProbe(governed, {
        key,
        owner: instanceId,
        requestId: randomUUID(),
        coordinatorFence: coordinatorFenceToken,
        currentFence: () => (storage.serving() ? coordinatorFenceToken : -1),
        cost: 1,
        signal,
        send,
      });
    }
  }

  let schedule: SourceSchedule | undefined;
  const intake = createWebhookHandlers({
    ...notice,
    scope,
    forgeId: GITHUB_FORGE,
    ...(linear === undefined
      ? {}
      : {
          linear: {
            organizationId: linear.organizationId,
            teamIds: new Set(linear.teamIds),
          },
        }),
  });
  return {
    webhook: createWebhookVerifier({ secrets, nowMs }),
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
    notifyGithubRefusal() {
      schedule?.wakeRepair();
    },
    start() {
      schedule = startSourceSchedule({
        ...notice,
        clock,
        sources,
        scope,
        refresher,
        scanner,
        recover,
        ...(repair === undefined ? {} : { repair }),
      });
      const started = schedule;
      return {
        async [Symbol.asyncDispose]() {
          stopping.abort();
          await started[Symbol.asyncDispose]();
        },
      };
    },
  };
}
