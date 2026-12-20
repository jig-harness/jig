/** Gather tracker queues before any repository derives its own pickups. */
import { openTracker } from "../../skills/do-item/scripts/lib/tracker/index.ts";
import {
  type Tracker,
  type CanonicalState,
  workingStates,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { nativeQueueRequirements } from "../../skills/do-item/scripts/lib/tracker/dispatch-source.ts";
import { swallow } from "../../shared/errors.ts";
import { log } from "../../shared/log.ts";
import {
  dispatchCap,
  type Slots,
  slotTable,
  workerSlotsHeld,
} from "./accounts.ts";
import { serves } from "./account-stages.ts";
import { stageCapBlock } from "./account-stage-caps.ts";
import { driversOf } from "./host-drivers.ts";
import { pickupReads } from "./pickup-reads.ts";
import { trackerConfigOf } from "./section.ts";
import { PARKED_EPIC_STATES, sharedView } from "./sources/served-reads.ts";
import { allRecords, tickBound, type TickContext } from "./tick-context.ts";
import { facetBound } from "./sources/tracker-facets.ts";
import type { OpenedRepo } from "./tick-observe.ts";
import type { ServedView } from "./sources/served-reads.ts";
import {
  type ScopeEntry,
  scopeId,
  writeLinearScopes,
} from "./linear-scopes.ts";

/** The same adapter serves preloading and the repository's later interpretation. */
export function trackerFor(opened: OpenedRepo): Tracker {
  opened.tracker ??= openTracker(
    trackerConfigOf(opened.values, opened.repo.slug),
    opened.repo.path,
  );
  return opened.tracker;
}

/** The people whose queues a repository's pickups read: the machine's, where it picks up. */
export function servedPeople(
  repo: OpenedRepo,
  context: Pick<TickContext, "options">,
) {
  return repo.stages.has("pickup") ||
    (repo.owner && repo.stages.has("epic-accept"))
    ? (context.options.machine?.serve ?? [])
    : [];
}

/** Whether a repository reads a tracker queue this tick: it picks up for people, or names its own identity. */
export function readsQueue(
  repo: OpenedRepo,
  context: Pick<TickContext, "options">,
): boolean {
  return (
    servedPeople(repo, context).length > 0 || repo.section.identity !== null
  );
}

/** Whether some account has room for a pickup, by `records`: always without a machine file. */
export function pickupHeadroom(
  context: Pick<TickContext, "options" | "nowMs" | "weights" | "drivers">,
  records: Parameters<typeof slotTable>[1],
): boolean {
  const machine = context.options.machine;
  return (
    machine == null ||
    slotTable(
      machine.accounts,
      records,
      context.nowMs,
      undefined,
      context.weights,
      driversOf(context.drivers),
    ).some(takesPickup)
  );
}

/** Whether an account's slots could take a pickup now: it serves the stage and has a free, unwalled slot below its dispatch cap and within any pickup stage cap, worker leases read and counted, and a positive weight. */
export function takesPickup(slot: Slots): boolean {
  return (
    serves(slot.account, "pickup") &&
    slot.workerLeasesUnread === undefined &&
    slot.held < dispatchCap(slot.account) &&
    slot.held + workerSlotsHeld(slot) < slot.account.maxPerAccount &&
    stageCapBlock(slot, "pickup") === null &&
    slot.wall === null &&
    !slot.wallUnrecorded &&
    (slot.weight.configured ?? 0) > 0
  );
}

/** Whether this tick has room for a pickup; no room allows a young kept reading to serve without a probe. */
function trackerHeadroom(context: TickContext): boolean {
  return pickupHeadroom(context, allRecords(context));
}

/** The native state superset needed by this repository's factory, served queues, claim watch and finished epics. */
export function queueRequirements(
  repo: OpenedRepo,
  tracker: Tracker,
  served: boolean,
): string[] {
  const states = new Set<CanonicalState>([
    ...workingStates(tracker),
    ...PARKED_EPIC_STATES,
  ]);
  if (repo.section.identity !== null)
    for (const state of repo.section.states)
      states.add(state as CanonicalState);
  if (served)
    for (const state of ["triage", "backlog", "todo", "blocked"] as const)
      states.add(state);
  return nativeQueueRequirements(tracker, [...states]);
}

/**
 * All configurations are in hand before any queue is opened. The shared
 * view groups by native tracker scope and person, keeping a rejected read
 * too so repository derivation never retries a failed scope in this tick.
 * Read failures are reported by each repository's normal tracker boundary.
 */
export async function prepareTrackers(
  opened: readonly OpenedRepo[],
  context: TickContext,
): Promise<void> {
  const bound = facetBound(tickBound(context)?.deadline);
  const origins = new Map<Tracker, OpenedRepo>();
  const needs = opened.flatMap((repo) => {
    try {
      const people = servedPeople(repo, context);
      if (!readsQueue(repo, context)) return [];
      const tracker = trackerFor(repo);
      if (tracker.dispatchSource === undefined) return [];
      origins.set(tracker, repo);
      const identities = new Set(
        people.flatMap((person) =>
          Object.entries(person.tracker)
            .filter(([adapter]) => adapter === tracker.adapter)
            .map(([, identity]) => identity),
        ),
      );
      if (repo.section.identity !== null) identities.add(repo.section.identity);
      const requirements = queueRequirements(repo, tracker, people.length > 0);
      return [...identities].map((identity) => ({
        tracker,
        identity,
        requirements,
      }));
    } catch (error) {
      // The repository's tracker read reports a configuration it cannot open.
      swallow(
        error,
        "preload tracker configuration; the repository read reports the failure",
      );
      return [];
    }
  });
  const scopes = new Map<string, Tracker[]>();
  const credentials = new Map<Tracker, string>();
  const grouped = await Promise.allSettled(
    needs.map(async ({ tracker }) => {
      const source = tracker.dispatchSource;
      if (source === undefined) return;
      const credential = await source.credential(bound);
      credentials.set(tracker, credential);
      const key = JSON.stringify([
        tracker.adapter,
        tracker.instance ?? "",
        tracker.team,
        credential,
      ]);
      const members = scopes.get(key) ?? [];
      if (!members.includes(tracker)) members.push(tracker);
      scopes.set(key, members);
    }),
  );
  for (const result of grouped) {
    if (result.status === "rejected")
      swallow(
        result.reason,
        "group tracker scope; the repository read reports the failure",
      );
  }
  const scopeIdentities = new Map<Tracker, string[]>();
  for (const members of scopes.values()) {
    const reads = new Map<string, Promise<unknown>>();
    const identities = [
      ...new Set(
        needs
          .filter(({ tracker }) => members.includes(tracker))
          .map(({ identity }) => identity),
      ),
    ].sort((a, b) => a.localeCompare(b));
    const requirements = [
      ...new Set([
        ...members.flatMap(
          (tracker) => tracker.dispatchSource?.requirements ?? [],
        ),
        ...needs
          .filter(({ tracker }) => members.includes(tracker))
          .flatMap(({ requirements }) => requirements),
      ]),
    ].sort((a, b) => a.localeCompare(b));
    for (const tracker of members) {
      scopeIdentities.set(tracker, identities);
      tracker.dispatchSource?.configure?.(requirements);
      tracker.dispatchSource?.shareReads?.(reads);
    }
  }
  const headroom = trackerHeadroom(context);
  const readings = await Promise.allSettled(
    needs.map(({ tracker, identity }) =>
      context.reads.pool.run(() =>
        sharedView(
          context.reads.servedViews,
          tracker,
          identity,
          {
            nowMs: context.nowMs,
            headroom,
            bound,
            scopeIdentities: scopeIdentities.get(tracker) ?? [identity],
          },
          pickupReads,
        ),
      ),
    ),
  );
  for (const result of readings) {
    if (result.status === "rejected")
      swallow(
        result.reason,
        "preload tracker scope; the shared view retains the failed read",
      );
  }
  if (context.options.apply === true)
    recordLinearScopes(opened, {
      needs,
      readings,
      origins,
      credentials,
      identities: scopeIdentities,
      nowMs: context.nowMs,
    });
}

/** The issues a view's reading names: its queue, their relations and parents, and the work in progress. */
function namedKeys(view: ServedView): string[] {
  const keys = new Set<string>();
  for (const held of view.open()) {
    keys.add(held.issue.identifier);
    for (const relation of held.relations ?? []) keys.add(relation.issue);
    if (held.parent) keys.add(held.parent.issue.identifier);
  }
  for (const issue of view.progress()) keys.add(issue.identifier);
  return [...keys];
}

/**
 * Keep, for the Linear change probe, the scope each opened repository
 * reads (`linear-scopes.ts`): only an applying tick's, and only a
 * credential the tracker identifies across processes. A register that is
 * not written leaves the probe the last one; the tick goes on.
 */
export function recordLinearScopes(
  opened: readonly Pick<OpenedRepo, "repo" | "values">[],
  read: {
    needs: readonly { tracker: Tracker }[];
    readings: readonly PromiseSettledResult<ServedView>[];
    origins: ReadonlyMap<Tracker, Pick<OpenedRepo, "repo" | "values">>;
    credentials: ReadonlyMap<Tracker, string>;
    identities: ReadonlyMap<Tracker, string[]>;
    nowMs: number;
  },
  dir?: string,
): void {
  const entries: Record<string, ScopeEntry> = {};
  // A repository whose reading failed keeps the entry an earlier tick wrote.
  const unread = new Set<string>();
  read.needs.forEach(({ tracker }, i) => {
    const repo = read.origins.get(tracker);
    const credential = read.credentials.get(tracker);
    if (
      tracker.adapter !== "linear" ||
      tracker.dispatchSource?.persistent === false ||
      repo === undefined
    )
      return;
    const path = repo.repo.path;
    const reading = read.readings[i];
    if (
      credential === undefined ||
      reading?.status !== "fulfilled" ||
      reading.value.limited != null ||
      reading.value.unavailable !== undefined
    ) {
      unread.add(path);
      return;
    }
    const instance = tracker.instance ?? "";
    entries[path] = {
      scope: scopeId({ instance, team: tracker.team, credential }),
      team: tracker.team,
      instance,
      credential,
      identities: read.identities.get(tracker) ?? [],
      keys: [
        ...new Set([
          ...(entries[path]?.keys ?? []),
          ...namedKeys(reading.value),
        ]),
      ],
      slug: repo.repo.slug,
      issueTracker: repo.values.issue_tracker ?? null,
      at: read.nowMs,
    };
  });
  for (const path of unread) delete entries[path];
  const written = writeLinearScopes(
    opened.map((repo) => repo.repo.path).filter((path) => !unread.has(path)),
    entries,
    dir,
  );
  // The probe asks only the scopes recorded here: a register that is not
  // written is said where the host's operator reads, and the tick goes on.
  if (!written.ok)
    log.warn(
      "the Linear scopes for the change probe were not recorded; it asks the last ones recorded, until they are a day old",
      { reason: written.failure.reason },
    );
}
