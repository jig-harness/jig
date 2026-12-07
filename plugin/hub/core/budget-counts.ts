/**
 * How many enrolled hosts share each budget a host reads, counted from the
 * scopes the hub approved and nothing the host sends: `hello` carries no
 * login, key, token or hash of one ([ADR-0028](../../../docs/adr/ADR-0028-a-person-profile-stays-on-the-host.md)).
 *
 * Every host that reads with one tracker key or one forge account must be
 * approved for what it reads, so the hosts approved for a forge owner or a
 * tracker queue are an upper bound on the hosts sharing any one quota inside
 * it. A quota can span scopes, though: a GitHub user's limit is one across
 * every owner that user's tokens reach, a Linear user's across every team.
 * So the answer carries, beside the count per scope, the count per service
 * (every live host approved for any of the service's scopes, the asking
 * host always included), and a host that falls back divides its share by
 * the service's count (`plugin/shared/outbound/fallback-share.ts`): it may
 * get a smaller share than it needs, never a larger one.
 */
import type { Enrollment } from "./host-operations.ts";
import type { HostScope } from "./host-wire.ts";

/** The capability a hub's `hello` answer names when it carries `budgets`. */
export const BUDGET_COUNTS_CAPABILITY = "budget-counts-v1";

/**
 * One service's counts: every host approved for any of its scopes, and the
 * hosts approved for each scope the asking host is (a forge owner, lower
 * case; a tracker queue, upper case).
 */
export interface ServiceCount {
  readonly hosts: number;
  readonly scopes: readonly {
    readonly scope: string;
    readonly hosts: number;
  }[];
}

/** The `budgets` field of a `hello` answer. */
export interface BudgetCounts {
  readonly forge: ServiceCount;
  readonly tracker: ServiceCount;
}

/** The forge owner of a repository (`owner/name`), lower case. */
function ownerOf(repository: string): string {
  return repository.slice(0, repository.indexOf("/")).toLowerCase();
}

function owners(scope: HostScope): Set<string> {
  return new Set(scope.repositories.map(ownerOf));
}

function queues(scope: HostScope): Set<string> {
  return new Set(scope.queues.map((queue) => queue.toUpperCase()));
}

function count(
  self: string,
  mine: ReadonlySet<string>,
  live: readonly { host: string; scopes: ReadonlySet<string> }[],
): ServiceCount {
  const hosts = new Set([self]);
  for (const other of live) if (other.scopes.size > 0) hosts.add(other.host);
  const scopes = [...mine]
    .sort((left, right) => left.localeCompare(right))
    .map((scope) => {
      const sharing = new Set([self]);
      for (const other of live)
        if (other.scopes.has(scope)) sharing.add(other.host);
      return { scope, hosts: sharing.size };
    });
  return { hosts: hosts.size, scopes };
}

/**
 * The counts for `self`, whose approved scope is `scope`, among `hosts`:
 * those not revoked and whose credential is still live at `now` count.
 */
export function budgetCounts(
  self: string,
  scope: HostScope,
  hosts: readonly Enrollment[],
  now: number,
): BudgetCounts {
  const live = hosts.filter(
    (host) =>
      host.host !== self && host.revokedAt === null && host.expiresAt > now,
  );
  return {
    forge: count(
      self,
      owners(scope),
      live.map((host) => ({ host: host.host, scopes: owners(host.scope) })),
    ),
    tracker: count(
      self,
      queues(scope),
      live.map((host) => ({ host: host.host, scopes: queues(host.scope) })),
    ),
  };
}
