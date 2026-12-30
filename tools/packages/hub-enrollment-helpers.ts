// Scope: standalone setup, rollout, provider and cleanup helpers used by
// `hub-enrollment-fixture.ts`. Kept free of `bun:test` because the formal
// replay imports `hub-enrollment-fixture.ts`.
import { strict as assert } from "node:assert";
import { SQL } from "bun";
import type {
  HubIdentityOptions,
  OidcAccess,
} from "../../packages/hub/src/identity/context.ts";
import type { createHubIdentity } from "../../packages/hub/src/identity/index.ts";
import { adoptProvider } from "../../packages/hub/src/program/adopt-provider.ts";
import { pushTransitionKeysFor } from "../../packages/hub/src/push/delivery.ts";
import type { PushRuntimeConfig } from "../../packages/hub/src/push/runtime.ts";
import type {
  HubRecoveryOptions,
  RecoveredHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import { provisionPostgres } from "../../packages/hub/src/storage/postgres/connection.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import { databaseAt, onPostgres } from "../design/hub-storage-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";

/** An empty store for the Hub, on the engine that these tests run on. */
export async function provisionStore(config: Parameters<typeof provision>[0]) {
  if (!onPostgres) return provision(config);
  const { storeUrl } = await import("./hub-postgres-engine.ts");
  const { databasePath, instance } = config;
  const url = storeUrl(databasePath);
  await provisionPostgres({ url, instance, timeoutMs: 60_000 });
}

/** These cases start after a new Hub's first six minutes: a deadline long past
 * stands for a first start that is over. */
export async function endFirstStartHold(config: {
  readonly databasePath: string;
  readonly postgres?: { readonly url: string };
}) {
  if (config.postgres) {
    const db = new SQL(config.postgres.url, { max: 1, connectionTimeout: 5 });
    try {
      await db`UPDATE instance_root SET quarantine_until=1`;
    } finally {
      await db.close({ timeout: 1 });
    }
    return;
  }
  using db = databaseAt(config.databasePath);
  db.run("UPDATE instance_root SET quarantine_until=1");
}

export type Rollout = NonNullable<
  Parameters<typeof createHubIdentity>[0]["rollout"]
> &
  Pick<NonNullable<HubRecoveryOptions["start"]>, "cleanStop">;

/** What one start of a Hub does when it takes part in rolling upgrades. */
export function rolloutStart(rollout?: Rollout) {
  return {
    rollout,
    recovery: rollout ? { start: rollout } : {},
    async settle(hub: RecoveredHubStorage) {
      if (rollout) assert((await hub.settleHubStart(rollout.hubDigest)).ok);
    },
  };
}

export const verifiedHostsOf = (options: {
  dashboardApprovalHosts?: readonly string[];
}) => options.dashboardApprovalHosts ?? [];

/** What the Hub reads of a repository's GitHub policy, as far as a test gives
 * it. */
export function githubPolicy({
  githubParking,
  githubCloseLabels,
}: {
  readonly githubParking?: HubIdentityOptions["githubParking"];
  readonly githubCloseLabels?: HubIdentityOptions["githubCloseLabels"];
}) {
  return {
    ...(githubParking ? { githubParking } : {}),
    ...(githubCloseLabels ? { githubCloseLabels } : {}),
  };
}

export function fixturePushTransitions(
  options: {
    readonly push?: PushRuntimeConfig;
    readonly pushTransitionKeys?: HubRecoveryOptions["pushTransitionKeys"];
  },
  repositories: Parameters<typeof pushTransitionKeysFor>[0],
) {
  return (
    options.pushTransitionKeys ??
    (options.push ? pushTransitionKeysFor(repositories) : undefined)
  );
}

/** The provider's settings of this start, with their mapping adopted as the
 * program does. */
export async function adoptedProvider(
  hub: Pick<RecoveredHubStorage, "adoptGroupGrants">,
  settings: (() => Omit<OidcAccess, "served"> | undefined) | undefined,
  repositories: readonly { readonly repoId: string }[],
  pushStore: Parameters<typeof adoptProvider>[2],
): Promise<OidcAccess | undefined> {
  const oidc = settings?.();
  assert((await adoptProvider(hub, oidc, pushStore)).ok);
  return (
    oidc && { ...oidc, served: () => repositories.map(({ repoId }) => repoId) }
  );
}

export async function runCleanupStep(
  done: boolean,
  errors: unknown[],
  step: () => unknown,
): Promise<boolean> {
  if (done) return true;
  try {
    await step();
    return true;
  } catch (error) {
    errors.push(error);
    return false;
  }
}

export function throwCollected(
  errors: readonly unknown[],
  message: string,
): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new HubFixtureError(message, {
      cause: new AggregateError(errors, message),
    });
  }
}
