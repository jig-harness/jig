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
 * So the answer carries, beside the count per scope, the count per service,
 * and a host that falls back divides its share by the service's count
 * (`plugin/shared/outbound/fallback-share.ts`). The forge's counts every
 * host approved for a repository. The tracker's counts every host approved
 * for a repository or a queue: a repository names its own tracker, so a
 * host with no queue may still read one. The asking host is always counted,
 * and so is every host not revoked: one whose credential expired still
 * reads for itself.
 */
import type { Enrollment } from "./host-operations.ts";
import type { HostScope } from "./host-wire.ts";

/** The capability a hub's `hello` answer names when it carries `budgets`. */
export const BUDGET_COUNTS_CAPABILITY = "budget-counts-v1";

/**
 * One service's counts: every host that may read the service, and the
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
  others: readonly {
    host: string;
    reads: boolean;
    scopes: ReadonlySet<string>;
  }[],
): ServiceCount {
  const hosts = new Set([self]);
  for (const other of others) if (other.reads) hosts.add(other.host);
  const scopes = [...mine]
    .sort((left, right) => left.localeCompare(right))
    .map((scope) => {
      const sharing = new Set([self]);
      for (const other of others)
        if (other.scopes.has(scope)) sharing.add(other.host);
      return { scope, hosts: sharing.size };
    });
  return { hosts: hosts.size, scopes };
}

/**
 * The counts for `self`, whose approved scope is `scope`, among `hosts`:
 * every host not revoked counts, whether or not its credential is live.
 */
export function budgetCounts(
  self: string,
  scope: HostScope,
  hosts: readonly Enrollment[],
): BudgetCounts {
  const others = hosts.filter(
    (host) => host.host !== self && host.revokedAt === null,
  );
  return {
    forge: count(
      self,
      owners(scope),
      others.map((host) => ({
        host: host.host,
        reads: host.scope.repositories.length > 0,
        scopes: owners(host.scope),
      })),
    ),
    tracker: count(
      self,
      queues(scope),
      others.map((host) => ({
        host: host.host,
        reads:
          host.scope.repositories.length > 0 || host.scope.queues.length > 0,
        scopes: queues(host.scope),
      })),
    ),
  };
}
