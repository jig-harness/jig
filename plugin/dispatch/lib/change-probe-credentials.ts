/**
 * The forge credentials a change probe reads with (`change-probe.ts`).
 *
 * A host may serve several people's forge accounts (the machine file's
 * `serve` entries), and the forge client may pick its account by the
 * repository a command addresses. One run as one account would then read
 * only the repositories that account can see. So the probe asks, for each
 * repository it reads, which quota owner a run addressing it spends
 * (`ProbeForge.credential`: on GitHub the budget's own owner, found and kept
 * per repository, once a day, and shared with the tick), and groups the
 * repositories by it:
 *
 * - **One run per established owner.** The run names one of its
 *   repositories (its scope), so the client picks that repository's account
 *   for it and the budget admits it against that owner's probe share and
 *   records it there.
 * - **One run as the signed-in account** for the repositories whose owner
 *   is not established, and for every repository of a client that sends a
 *   token, whose user is the same whatever the repository: it names no
 *   repository, so the client uses the account it uses outside every
 *   checkout. A repository whose owner lookup failed is read here, and the
 *   report says why.
 *
 * A client that picks one account for every repository has one owner, so
 * the probe makes one run.
 *
 * Each owner's run reads from its own last read (`lastRead`): its window
 * starts the overlap before that, so an owner whose runs were skipped reads
 * the whole gap when it runs again, up to the longest window. A run refused
 * for a rate limit skips that credential only: its repositories keep what
 * the last probe saw of them, its last read time and its last cost
 * (`keepRefused`, `readsAfter`, `spendsAfter`), so they are neither woken
 * nor forgotten, and the next run of that credential, or the sweep, finds
 * their changes. Any other failure fails the whole probe: a read in part is
 * never decided from.
 */
import { type Failure, ok, type Outcome } from "../../shared/outcome.ts";
import { outboundOf } from "../../shared/outbound/failure.ts";
import { inProbe } from "../../shared/outbound/probe-share.ts";
import { isoFromMs } from "../../shared/time.ts";
import type { ProbeForge, ProbeRead, ProbeState } from "./change-probe.ts";
import {
  FORGE_SEARCH_POINTS,
  type ObservedForgeSpends,
} from "./probe-floor.ts";

/** Whose allowance a run addressing one repository spends. */
export interface ProbeCredential {
  /** The quota owner's record key. */
  owner: string;
  /** Whose allowance, for a person. */
  account: string;
  /**
   * Whether the owner was established for this repository, so a run naming
   * it spends that owner's allowance; otherwise the repository is read by
   * the signed-in account's run.
   */
  scoped: boolean;
  /** Why the owner lookup for this repository failed, when it did: the repository is then read as the signed-in account. */
  lookupFailed?: string;
}

/** A repository read as the signed-in account because its owner lookup failed, and why. */
export interface LookupFailure {
  slug: string;
  reason: string;
}

/** The key of the run with no scope when no owner is known for it, and of a legacy state's single cost. */
export const SIGNED_IN = "signed-in";
/** Whose the run with no scope is, for a person. */
export const SIGNED_IN_ACCOUNT = "the signed-in account";

/** The repositories one credential's run reads. */
export interface ProbeGroup {
  /** The quota owner's record key. */
  owner: string;
  account: string;
  /** The repository the run names, so the client picks the group's account; `null` for the signed-in account's run. */
  scope: string | null;
  slugs: string[];
  /** The repositories in it whose owner lookup failed, and why. */
  lookupFailed: LookupFailure[];
}

/** Why a credential's run was refused for a rate limit, and when that clears (ISO). */
export interface ProbeRefusal {
  reason: string;
  until: string | null;
}

/** What one credential's run read, or why it was skipped. */
export interface CredentialReport {
  account: string;
  owner: string;
  /** The repositories this credential's run read. */
  probed: string[];
  /** Where its window started (ISO, to the second). */
  since: string;
  /** The repositories it read as the signed-in account because their owner lookup failed, and why. */
  lookupFailed?: LookupFailure[];
  /** Those of them its account cannot see. */
  unseen: string[];
  calls: number;
  cost: number;
  remaining: number | null;
  /** With a run refused for a rate limit: why, and when it clears; it read nothing. */
  refused?: ProbeRefusal;
}

/** One group's run: what it read, or the refusal that skipped it. */
export interface GroupRun {
  group: ProbeGroup;
  /** Where the run's window started (ISO, to the second). */
  since: string;
  read: ProbeRead | null;
  refused?: ProbeRefusal;
}

/**
 * `slugs` grouped by the credential a run addressing each spends, in the
 * order they are first met: one group for each established owner, one for
 * the rest. A forge that cannot say (no `credential`) puts every repository
 * in the signed-in account's run. Each lookup is the probe's request.
 */
export async function probeGroups(
  slugs: readonly string[],
  forge: ProbeForge,
): Promise<ProbeGroup[]> {
  const groups = new Map<string, ProbeGroup>();
  for (const slug of slugs) {
    const found = (await inProbe(() => forge.credential?.(slug))) ?? null;
    const own = groupOf(slug, found);
    const key = own.scope === null ? "unscoped" : `scoped:${own.owner}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, own);
    else joined(group, own);
  }
  return [...groups.values()];
}

/** The group `slug` would start: its established owner's, else the signed-in account's. */
function groupOf(slug: string, found: ProbeCredential | null): ProbeGroup {
  if (found?.scoped === true)
    return {
      owner: found.owner,
      account: found.account,
      scope: slug,
      slugs: [slug],
      lookupFailed: [],
    };
  const reason = found?.lookupFailed;
  return {
    owner:
      found?.lookupFailed === undefined
        ? (found?.owner ?? SIGNED_IN)
        : SIGNED_IN,
    account: SIGNED_IN_ACCOUNT,
    scope: null,
    slugs: [slug],
    lookupFailed: reason === undefined ? [] : [{ slug, reason }],
  };
}

/** `own`'s repository added to `group`; unscoped repositories of more than one owner are one run whose owner is the client's. */
function joined(group: ProbeGroup, own: ProbeGroup): void {
  group.slugs.push(...own.slugs);
  group.lookupFailed.push(...own.lookupFailed);
  if (group.owner !== own.owner) group.owner = SIGNED_IN;
}

/** A failure refused for a rate limit, as the refusal that skips its run; `null` for any other. */
function refusalOf(failure: Failure<string>): ProbeRefusal | null {
  const outbound = outboundOf(failure);
  if (outbound?.code !== "rate-limited") return null;
  return {
    reason: failure.reason,
    until: outbound.until === undefined ? null : isoFromMs(outbound.until),
  };
}

/**
 * Each group's run, one after another, each the probe's request, from where
 * `sinceOf` starts its window: what it read, or the rate-limit refusal that
 * skipped it; any other failure as it is. Each run reads the served pickup
 * repositories among its own.
 */
export async function readGroups(
  groups: readonly ProbeGroup[],
  sinceOf: (group: ProbeGroup) => string,
  pickups: readonly string[],
  forge: ProbeForge,
): Promise<Outcome<GroupRun[], "unreadable">> {
  const runs: GroupRun[] = [];
  for (const group of groups) {
    const since = sinceOf(group);
    const own = pickups.filter((slug) => group.slugs.includes(slug));
    const read = await inProbe(() =>
      forge.search(group.slugs, since, own, group.scope),
    );
    if (read.ok) {
      runs.push({ group, since, read: read.value });
      continue;
    }
    const refused = refusalOf(read.failure);
    if (refused === null) return read;
    runs.push({ group, since, read: null, refused });
  }
  return ok(runs);
}

/** The earliest window the runs read from (ISO, to the second); `null` with none. */
export function earliestSince(runs: readonly GroupRun[]): string | null {
  return runs.reduce<string | null>(
    (earliest, run) =>
      earliest === null || run.since < earliest ? run.since : earliest,
    null,
  );
}

/** The runs that read, as one read: their results together, calls and cost summed, the least known remaining. */
export function mergedRead(runs: readonly GroupRun[]): ProbeRead {
  const merged: ProbeRead = {
    changed: [],
    open: [],
    unseen: [],
    calls: 0,
    cost: 0,
    remaining: null,
  };
  for (const { read } of runs) {
    if (read === null) continue;
    merged.changed.push(...read.changed);
    merged.open.push(...read.open);
    merged.unseen.push(...read.unseen);
    merged.calls += read.calls;
    merged.cost += read.cost;
    if (read.remaining !== null)
      merged.remaining =
        merged.remaining === null
          ? read.remaining
          : Math.min(merged.remaining, read.remaining);
  }
  return merged;
}

/** Each credential's part of the report. */
export function credentialReports(
  runs: readonly GroupRun[],
): CredentialReport[] {
  return runs.map(({ group, since, read, refused }) => {
    const base = {
      account: group.account,
      owner: group.owner,
      probed: [...group.slugs],
      since,
      ...(group.lookupFailed.length === 0
        ? {}
        : { lookupFailed: [...group.lookupFailed] }),
    };
    if (read === null)
      return {
        ...base,
        unseen: [],
        calls: 0,
        cost: 0,
        remaining: null,
        ...(refused === undefined ? {} : { refused }),
      };
    const { unseen, calls, cost, remaining } = read;
    return { ...base, unseen, calls, cost, remaining };
  });
}

/** Whether `key` (`slug#number`) is one of `slugs`' pull requests or issues. */
function ofSlugs(key: string, slugs: ReadonlySet<string>): boolean {
  const at = key.lastIndexOf("#");
  return at > 0 && slugs.has(key.slice(0, at));
}

/**
 * What the last probe saw of the refused runs' repositories, kept into
 * `next` as it was: every update time and every open pull request's head
 * and checks it kept for them, whatever their age. A skipped credential's
 * repositories are neither woken nor forgotten, and its next run compares
 * with what was seen before the skip.
 */
export function keepRefused(
  previous: ProbeState | null,
  runs: readonly GroupRun[],
  next: { updated: Record<string, string>; checks: Record<string, string> },
): void {
  keepFor(
    previous,
    new Set(runs.filter((r) => r.read === null).flatMap((r) => r.group.slugs)),
    next,
  );
}

/** Keep what a credential could not see, so becoming visible again compares with its last known baseline. */
export function keepUnseen(
  previous: ProbeState | null,
  runs: readonly GroupRun[],
  next: { updated: Record<string, string>; checks: Record<string, string> },
): void {
  keepFor(
    previous,
    new Set(runs.flatMap(({ read }) => read?.unseen ?? [])),
    next,
  );
}

/** Keep each selected repository's last state without making it advance its credential's read window. */
function keepFor(
  previous: ProbeState | null,
  slugs: ReadonlySet<string>,
  next: { updated: Record<string, string>; checks: Record<string, string> },
): void {
  if (previous === null || slugs.size === 0) return;
  for (const [key, at] of Object.entries(previous.updated))
    if (ofSlugs(key, slugs)) next.updated[key] = at;
  for (const [key, seen] of Object.entries(previous.checks))
    if (ofSlugs(key, slugs)) next.checks[key] = seen;
}

/**
 * When `owner`'s run last read, in epoch milliseconds: its own time, or the
 * newest repository baseline in the group when an owner changed, or the last
 * probe's time for older state. An unseen repository's older baseline does
 * not make its visible siblings repeat that old search; the sweep owns the
 * unseen repository until it returns. `null` means no state.
 */
export function lastRead(
  previous: ProbeState | null,
  owner: string,
  slugs: readonly string[] = [],
): number | null {
  if (previous === null) return null;
  const own = previous.probedBy?.[owner];
  if (own !== undefined) return own;
  const baselines = slugs
    .map((slug) => previous.probedFor?.[slug])
    .filter((read): read is number => typeof read === "number");
  return baselines.length === 0 ? previous.probedAt : Math.max(...baselines);
}

/**
 * When each quota owner's run last read, after this probe at `now`: a run
 * that read now, a refused one its time before, unchanged (none for an
 * owner never read); an owner no longer read is dropped.
 */
export function readsAfter(
  previous: ProbeState | null,
  runs: readonly GroupRun[],
  now: number,
): Record<string, number> {
  const reads: Record<string, number> = {};
  for (const { group, read } of runs) {
    const before = lastRead(previous, group.owner);
    if (read !== null) reads[group.owner] = now;
    else if (before !== null) reads[group.owner] = before;
  }
  return reads;
}

/** Each repository's last successful read, retained while its account changes or discovery backs off. */
export function readsForAfter(
  previous: ProbeState | null,
  runs: readonly GroupRun[],
  now: number,
): Record<string, number> {
  const reads: Record<string, number> = {};
  for (const { group, read } of runs)
    for (const slug of group.slugs) {
      const before =
        previous?.probedFor?.[slug] ?? lastRead(previous, group.owner);
      if (read !== null && !read.unseen.includes(slug)) reads[slug] = now;
      else if (before !== null) reads[slug] = before;
    }
  return reads;
}

/**
 * Each quota owner's cost this probe: a run that read gives its own, a
 * refused one keeps the last applied run's, or the estimate for an owner
 * with none, so the floor counts its allowance; an owner no longer read is
 * dropped.
 */
export function spendsAfter(
  previous: ObservedForgeSpends | undefined,
  runs: readonly GroupRun[],
): ObservedForgeSpends {
  const spends: ObservedForgeSpends = {};
  for (const { group, read } of runs) {
    const kept = previous?.[group.owner];
    if (read !== null)
      spends[group.owner] = {
        points: read.cost,
        requests: 0,
        account: group.account,
      };
    else
      spends[group.owner] = kept ?? {
        points: FORGE_SEARCH_POINTS,
        requests: 0,
        account: group.account,
      };
  }
  return spends;
}
