/**
 * The fall-back divisor: how many enrolled hosts may read one shared budget
 * while the hub does not answer them. A host enrolled in a hub reads through
 * it; when the hub stops, every host reads for itself, and a budget that
 * belongs to one person or one organization (a GitHub user's tokens, a
 * Linear user's keys) is read by all of them at once. The hub's `hello`
 * answer says, for each service, how many enrolled hosts are approved to
 * read it (`plugin/hub/core/budget-counts.ts`), and the host keeps the last
 * count (`plugin/dispatch/lib/hub-budget-counts.ts`). While it reads for
 * itself, the dispatcher's share of each window of that service and the
 * change probes' share are each divided by that count, so the hosts together
 * spend no more than one host would.
 *
 * The count is per service, not per scope: a GitHub user's limit is one
 * across every owner that user's tokens read, and a Linear user's across
 * every team, so the hosts that share one quota can be approved for
 * different scopes. A host with no count reads with the whole share.
 */

/** The services a hub counts hosts for: the forge, and the tracker queues. */
export type FallbackService = "forge" | "tracker";

/** The hosts each service's budget is shared with while the hub does not answer; absent for a service with no count. */
export type FallbackCounts = Partial<Record<FallbackService, number>>;

/** The variable that hands the counts to an outbound-capable child the dispatcher starts. */
export const FALLBACK_COUNTS_ENV = "JIG_FALLBACK_HOSTS";

let counts: FallbackCounts | null = null;

/**
 * The service a budget system's reads spend: GitHub's limits are the forge's
 * (a GitHub Issues queue spends them too), Linear's and Jira's the tracker's.
 * Any other system (a model provider) is no host's to share: `null`.
 */
export function fallbackService(system: string): FallbackService | null {
  const name = system.toLowerCase();
  if (name === "github") return "forge";
  if (name === "linear" || name === "jira") return "tracker";
  return null;
}

/** Whether `value` is a count of hosts: a whole number of at least one. */
export function validHostCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** Make `next` the counts this process falls back with; `null` while the hub answers or when no count was ever received. */
export function setFallbackCounts(next: FallbackCounts | null): void {
  counts = next;
}

/** The counts this process falls back with, `null` when it reads with the whole share. */
export function currentFallbackCounts(): FallbackCounts | null {
  return counts;
}

/** What `system`'s shares are divided by in this process: 1 with no count. */
export function fallbackDivisor(system: string): number {
  const service = fallbackService(system);
  const count = service === null ? undefined : counts?.[service];
  return validHostCount(count) ? count : 1;
}

/** The counts to hand a child (`FALLBACK_COUNTS_ENV`); empty when this process has none. */
export function fallbackCountsForChild(): Record<string, string> {
  if (counts === null) return {};
  const parts = Object.entries(counts)
    .filter(([, count]) => validHostCount(count))
    .map(([service, count]) => `${service}=${count}`);
  return parts.length === 0 ? {} : { [FALLBACK_COUNTS_ENV]: parts.join(",") };
}

/** Take the counts a parent handed this process; nothing changes when none were handed or none read. */
export function inheritFallbackCounts(
  env: Record<string, string | undefined> = process.env,
): void {
  const text = env[FALLBACK_COUNTS_ENV];
  if (text === undefined || text === "") return;
  const read: FallbackCounts = {};
  for (const part of text.split(",")) {
    const [service, value] = part.split("=");
    const count = Number(value);
    if ((service === "forge" || service === "tracker") && validHostCount(count))
      read[service] = count;
  }
  if (Object.keys(read).length > 0) counts = read;
}
