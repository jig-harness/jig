/**
 * The Linear queues an enrolled host's tick reads through the hub
 * (`plugin/hub/core/world-rows.ts`), when and only when the hub can show a
 * queue whole and equal to what the host's own key would read; otherwise
 * the tick reads it on Linear, as without a hub.
 *
 * - **The same teams.** Linear grants access by team, so the hub's copy of
 *   a team's queue, its related issues and its parents is what the host's
 *   key would read only when both see the same teams. The hub reads the
 *   teams its application sees hourly (`teams`); the host reads the teams
 *   its key sees once a day and keeps them (`pickup-reads.ts`, under its
 *   credential's local one-way fingerprint, which never leaves the host). A
 *   queue is served only when the hub holds its team's set whole and it
 *   equals the host's.
 * - **The same people.** The queue read matches an assignee by email or
 *   display name; the hub's rows are matched by user id. The host resolves
 *   each email identity to the user ids that clause matches once a day and
 *   keeps them; a display-name identity, which another user may come to
 *   match within that day, and an identity that does not resolve read
 *   directly.
 * - **Whole and current, or not at all.** The hub answers the rows of the
 *   team's open issues assigned to those users in the queue's states,
 *   newest first, confirmed by its last complete rows inventory within the
 *   75-minute bound. An answer that is capped (too many rows, a row too
 *   large to keep, or too large to send), behind (an issue it names owed a
 *   read, holding a newer delivery, gone or known by another key), foreign
 *   (naming an issue of a team outside the host's scope, its rows withheld),
 *   names a selected state as a finished one, does not hold the team's
 *   states, does not parse with the adapter's own `rawRow`, or does not
 *   come at all (the hub stopped) is read directly instead, and the log
 *   says why: at debug level for an expected gap, as a warning for an
 *   answer that does not read.
 * - **The kept reading's probe.** A served scope's change probe answers
 *   from the hub: where the copy holds every queue of the probe whole, the
 *   kept reading (`sources/served-reads.ts`) is taken whole from it with no
 *   request to Linear; otherwise the probe goes to Linear, as without a
 *   hub. The dispatcher's wake-up probe between ticks
 *   (`change-probe-linear.ts`) is not this one and still asks Linear.
 * - **What the copy may lag.** A relation added or removed is no webhook
 *   type Linear documents, so it reaches the copy with the hourly rows
 *   inventory, within the 75-minute bound. A blocker the copy misses never
 *   starts the work: a pickup's fresh read re-reads the item's relations
 *   and each blocker's state on Linear (`directTrackerOf` unwraps this
 *   wrapper before launch-time checks). A removed blocker can hold the item
 *   back that long. An epic's children flags carry child ids only, so a
 *   team-membership change of the host's key shows in them only once the
 *   host's daily teams read sees it.
 *
 * Everything else the walk reads (issues by key, children, assignment
 * actors, write access, dependency state, the claim and its read-back, a
 * pickup's fresh read of its item) stays the host's own read.
 */
import { inQueueOrder } from "../../shared/linear-queue-selection.ts";
import { failureFields, swallow } from "../../shared/errors.ts";
import { coalesce } from "../../shared/outbound/coalesce.ts";
import { clearsByWaiting } from "../../shared/outbound/failure.ts";
import { log } from "../../shared/log.ts";
import { currentMs } from "../../shared/time.ts";
import type {
  DispatchRawIssue,
  DispatchSource,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { HubNotServed } from "./hub-forge.ts";
import { registerDirectTracker } from "./hub-github-tracker.ts";
import type { HubHeld, HubReadSlot, HubTick } from "./hub-tick.ts";
import { type PickupReads, pickupReads } from "./pickup-reads.ts";
import { readFailureOfError } from "./read-failures.ts";
import type { TickBound } from "./sources/bounded.ts";
import { type FacetBound, facetBound } from "./sources/tracker-facets.ts";
import { failureText } from "../../shared/failure-text.ts";
import { tickBound, type TickContext } from "./tick-context.ts";
import type { OpenedRepo } from "./tick-observe.ts";
import { readsQueue, trackerFor } from "./tick-trackers.ts";
import { FRESHNESS_BOUND_MS } from "./world-view.ts";

/** How long the host keeps the teams its key sees and an identity's users. */
const KEPT_MS = 24 * 60 * 60_000;

type Gap = { code: "not-held" | "malformed"; reason: string };

type NoteNotServed = (gap: Gap) => void;

/** Note why a queue was read directly: an expected gap quietly, an answer that does not read where the operator reads. */
function readDirectly(
  team: string,
  gap: Gap,
  onNotServed?: NoteNotServed,
  error?: unknown,
): void {
  onNotServed?.(gap);
  const message =
    "the hub's copy did not serve the Linear queue, so it is read on Linear";
  const fields = {
    team,
    reason: gap.reason,
    ...(error === undefined ? {} : failureFields(error)),
  };
  if (gap.code === "malformed") log.warn(message, fields);
  else log.debug(message, fields);
}

/** A value read once a day: kept under `key` with its time, read again past `KEPT_MS`; null when the read fails. */
async function keptDaily<T>(
  kept: PickupReads,
  key: string,
  read: () => Promise<T>,
  valid: (value: unknown) => value is T,
  nowMs: number,
): Promise<{ value: T } | null> {
  const held = kept.get<{ at?: unknown; value?: unknown }>(key);
  if (
    held !== null &&
    typeof held.at === "number" &&
    nowMs - held.at < KEPT_MS &&
    nowMs >= held.at &&
    valid(held.value)
  )
    return { value: held.value };
  try {
    const value = await read();
    kept.set(key, { at: nowMs, value });
    return { value };
  } catch (error) {
    // A failure that clears by waiting is noted; one that will not (an
    // answer that does not read, a refused key) is the operator's to see.
    const failure = readFailureOfError(error);
    const note =
      failure !== undefined && clearsByWaiting(failure.class)
        ? log.debug
        : log.warn;
    note("a Linear read the hub's queue is compared with failed", {
      key,
      reason: failureText(error),
      ...failureFields(error),
    });
    return null;
  }
}

const ids = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === "string");
const idsOrNull = (value: unknown): value is string[] | null =>
  value === null || ids(value);

/** The state names the source's queue read selects, from its shape; null when it names none. */
function queueStates(source: DispatchSource): string[] | null {
  try {
    const selectors: unknown = JSON.parse(source.shape ?? "null");
    if (!Array.isArray(selectors)) return null;
    return selectors
      .filter(
        (name): name is string =>
          typeof name === "string" && name.startsWith("queue-state:"),
      )
      .map((name) => name.slice("queue-state:".length));
  } catch (error) {
    swallow(error, "a queue whose shape does not read is read directly");
    return null;
  }
}

/** The rows a `queue-rows` answer holds when it is whole and current; why not otherwise. */
function servedRows(
  slot: HubReadSlot | null,
): { ok: true; rows: unknown[] } | { ok: false; gap: Gap } {
  if (typeof slot === "string")
    return notHeld("the hub's queue answer is too large for one read");
  if (slot === null)
    return notHeld(
      "the hub did not answer, or holds no complete rows inventory within the bound",
    );
  const read = queueAnswer(slot);
  if (read === null)
    return {
      ok: false,
      gap: {
        code: "malformed",
        reason: "the hub's queue answer does not read",
      },
    };
  const why = QUEUE_GAPS.find(([holds]) => holds(read))?.[1];
  return why === undefined ? { ok: true, rows: read.rows } : notHeld(why);
}

const notHeld = (reason: string) => ({
  ok: false as const,
  gap: { code: "not-held" as const, reason },
});

/** The facts of a `queue-rows` answer; null when one does not read. */
interface QueueAnswer {
  rows: unknown[];
  capped: boolean;
  behind: boolean;
  foreign: boolean;
  closedStates: unknown[] | null;
}

function queueAnswer(held: HubHeld): QueueAnswer | null {
  const value = (name: string) => held.facts[name]?.value;
  const [rows, capped, behind, foreign, closedStates] = [
    value("rows"),
    value("capped"),
    value("behind"),
    value("foreign"),
    value("closedStates"),
  ];
  const flags = [capped, behind, foreign];
  if (
    !Array.isArray(rows) ||
    !flags.every((flag) => typeof flag === "boolean") ||
    !(closedStates === null || Array.isArray(closedStates))
  )
    return null;
  return {
    rows,
    capped: capped === true,
    behind: behind === true,
    foreign: foreign === true,
    closedStates,
  };
}

/** Each reason an answer that reads is not whole and current, in the order they are judged. */
const QUEUE_GAPS: ReadonlyArray<[(read: QueueAnswer) => boolean, string]> = [
  [(read) => read.capped, "the queue has more rows than one answer holds"],
  [
    (read) => read.behind,
    "an issue the queue depends on is owed a read or holds a newer delivery",
  ],
  [
    (read) => read.foreign,
    "a row carries an issue of a team the hub does not serve, which no delivery moves",
  ],
  [
    (read) => read.closedStates === null,
    "the hub does not hold the team's states",
  ],
  [
    (read) => (read.closedStates?.length ?? 0) > 0,
    "a state the queue reads is a finished one, which the copy does not hold",
  ],
];

/** The teams the hub's application sees and the teams it serves this host, from a `teams` answer; `malformed` when the answer does not read. */
function hubTeams(
  slot: HubReadSlot | null,
): { teams: string[] | null; served: string[] } | "malformed" | null {
  if (slot === null || typeof slot === "string") return null;
  const teams = slot.facts.teams?.value;
  const served = slot.facts.served?.value;
  return idsOrNull(teams) && ids(served) ? { teams, served } : "malformed";
}

const sameTeams = (left: readonly string[], right: readonly string[]) => {
  const a = [...new Set(left)].sort((left, right) => left.localeCompare(right));
  const b = [...new Set(right)].sort((left, right) =>
    left.localeCompare(right),
  );
  return a.length === b.length && a.every((id, i) => id === b[i]);
};

/** What `linearHub` needs beside the hub. */
export interface LinearHubOptions {
  /** The Linear teams of the host's scope, by key in upper case. */
  readonly teams: readonly string[];
  readonly kept?: PickupReads;
  readonly bound?: FacetBound;
  readonly tickBound?: TickBound;
  readonly nowMs?: () => number;
}

/**
 * The trackers one tick reads through the hub: `serve` answers a tracker
 * whose Linear queue the hub may serve, wrapped to read it there, and null
 * for one read directly. The hub's teams are asked once a tick.
 */
export function linearHub(
  hub: Pick<HubTick, "read">,
  options: LinearHubOptions,
) {
  const kept = options.kept ?? pickupReads;
  const now = options.nowMs ?? currentMs;
  const bound = () => options.bound;
  const hubBound = options.tickBound;
  let teams: Promise<ReturnType<typeof hubTeams>> | undefined;

  function served(
    tracker: Tracker,
    source: ComparableSource,
    team: string,
    credential: string,
    onNotServed?: NoteNotServed,
  ): Tracker {
    const rawRow = source.rawRow.bind(source);
    const answers = new Map<string, Promise<DispatchRawIssue[] | null>>();
    /** The queue of `identity` from the hub's copy, asked once a tick; null, with why logged, when the copy does not hold it whole and current. */
    const fromHub = (identity: string) =>
      coalesce(answers, identity.toLowerCase(), async () => {
        // An email names one user; a display name may come to match another
        // user within the day the resolution is kept, so its queue could
        // look whole while missing that user's issues.
        if (!identity.includes("@")) {
          readDirectly(
            team,
            {
              code: "not-held",
              reason:
                "the queue's identity is a display name, which another user may come to match",
            },
            onNotServed,
          );
          return null;
        }
        const states = queueStates(source);
        const users = await keptDaily(
          kept,
          `hub-linear:assignees:${credential}:${identity.toLowerCase()}`,
          () => source.assignees(identity, bound()),
          idsOrNull,
          now(),
        );
        if (users === null || users.value === null || states === null) {
          readDirectly(
            team,
            {
              code: "not-held",
              reason: "the queue's identity or states do not resolve",
            },
            onNotServed,
          );
          return null;
        }
        const answer = await hub.read(
          [{ kind: "queue-rows", queue: team, assignees: users.value, states }],
          now() - FRESHNESS_BOUND_MS.background,
          undefined,
          undefined,
          hubBound,
        );
        const judged = servedRows(answer?.[0] ?? null);
        if (!judged.ok) {
          readDirectly(team, judged.gap, onNotServed);
          return null;
        }
        try {
          return inQueueOrder(judged.rows).map((row) => rawRow(row));
        } catch (error) {
          readDirectly(
            team,
            { code: "malformed", reason: failureText(error) },
            onNotServed,
            error,
          );
          return null;
        }
      });
    async function queue(
      identity: string,
      readOptions?: Parameters<DispatchSource["queue"]>[1],
    ): Promise<DispatchRawIssue[]> {
      // The answer serves this one reading; the next asks the hub again.
      const rows = await fromHub(identity);
      answers.delete(identity.toLowerCase());
      return rows ?? source.queue(identity, readOptions);
    }
    // The kept reading's change probe: where the copy holds every queue of
    // the probe whole, the reading is taken whole from it, with no request to
    // the tracker; otherwise the tracker is probed as without a hub, so a
    // queue the copy cannot serve costs no more than it did.
    const probe = tracker.changedSince;
    const changedSince: Tracker["changedSince"] =
      probe === undefined
        ? undefined
        : async (query, signal) => {
            const people = query.identities ?? [query.identity];
            const held = await Promise.all(people.map(fromHub));
            if (held.every((rows) => rows !== null))
              return { keys: [], complete: false, latest: null };
            for (const person of people) answers.delete(person.toLowerCase());
            return probe(query, signal);
          };
    const wrappedSource = Object.defineProperties(
      {},
      Object.getOwnPropertyDescriptors(source),
    ) as DispatchSource;
    Object.defineProperty(wrappedSource, "queue", { value: queue });
    const { changedSince: _probe, ...rest } = tracker;
    const wrapped: Tracker = {
      ...rest,
      ...(changedSince === undefined ? {} : { changedSince }),
      dispatchSource: wrappedSource,
    };
    registerDirectTracker(wrapped, tracker);
    return wrapped;
  }

  return {
    async serve(
      tracker: Tracker,
      onNotServed?: NoteNotServed,
    ): Promise<Tracker | null> {
      const source = readable(tracker, options.teams);
      if (source === null) return null;
      const team = tracker.team.toUpperCase();
      teams ??= hub
        .read(
          [{ kind: "teams" }],
          now() - FRESHNESS_BOUND_MS.background,
          undefined,
          undefined,
          hubBound,
        )
        .then((answer) => hubTeams(answer?.[0] ?? null));
      const hubSees = servedTeams(await teams, team, onNotServed);
      if (hubSees === null) return null;
      const own = await ownTeams(source, kept, bound(), now());
      if (typeof own === "string") return directly(team, own, onNotServed);
      if (!sameTeams(own.teams, hubSees))
        return directly(
          team,
          "the hub's application and the host's key do not see the same teams",
          onNotServed,
        );
      const { credential } = own;
      return served(tracker, source, team, credential, onNotServed);
    },
  };
}

/** The teams the hub's application sees, when it serves `team` and knows them whole; null, with why logged, otherwise. */
function servedTeams(
  answered: ReturnType<typeof hubTeams>,
  team: string,
  onNotServed?: NoteNotServed,
): string[] | null {
  if (answered === "malformed") {
    readDirectly(
      team,
      {
        code: "malformed",
        reason: "the hub's teams answer does not read",
      },
      onNotServed,
    );
    return null;
  }
  const why = hubTeamsGap(answered, team);
  if (why !== null || answered === null || answered.teams === null)
    return directly(team, why ?? "", onNotServed);
  return answered.teams;
}

/** The teams the source's key sees, kept a day under its fingerprint; why not, when they do not read. */
async function ownTeams(
  source: ComparableSource,
  kept: PickupReads,
  bound: FacetBound | undefined,
  nowMs: number,
): Promise<{ credential: string; teams: string[] } | string> {
  let credential: string | null;
  try {
    credential = await source.credential(bound);
  } catch (error) {
    swallow(error, "a key whose fingerprint does not read reads directly");
    credential = null;
  }
  if (credential === null) return "the key's fingerprint does not read";
  const own = await keptDaily(
    kept,
    `hub-linear:teams:${credential}`,
    () => source.teams(bound),
    ids,
    nowMs,
  );
  return own === null
    ? "the teams the host's key sees do not read"
    : { credential, teams: own.value };
}

/** A Linear dispatch source with the reads the hub's copy is compared with and taken apart by. */
type ComparableSource = DispatchSource &
  Required<Pick<DispatchSource, "rawRow" | "assignees" | "teams">>;

/** The tracker's dispatch source when its queue is a Linear one of `teams` whose key persists; null otherwise. */
function readable(
  tracker: Tracker,
  teams: readonly string[],
): ComparableSource | null {
  const source = tracker.dispatchSource;
  return tracker.adapter === "linear" &&
    source?.rawRow !== undefined &&
    source.teams !== undefined &&
    source.assignees !== undefined &&
    source.persistent !== false &&
    teams.includes(tracker.team.toUpperCase())
    ? (source as ComparableSource)
    : null;
}

/** Why the hub's teams answer does not let it serve `team`; null when it does. */
function hubTeamsGap(
  held: Exclude<ReturnType<typeof hubTeams>, "malformed">,
  team: string,
): string | null {
  if (held === null)
    return "the hub holds no read of its teams within the bound";
  if (!held.served.includes(team)) return "the hub does not serve this team";
  return held.teams === null
    ? "the teams the hub's application sees are not known whole"
    : null;
}

/** Read `team`'s queue directly, saying why. */
function directly(
  team: string,
  reason: string,
  onNotServed?: NoteNotServed,
): null {
  readDirectly(team, { code: "not-held", reason }, onNotServed);
  return null;
}

/** The Linear teams of a machine's hub scope, by key in upper case: its `serve_defaults`' Linear namespaces, as `hubScope` sends them. */
export function scopeTeams(
  machine: TickContext["options"]["machine"],
): string[] {
  return Object.keys(machine?.serveDefaults ?? {}).flatMap((queue) =>
    queue.startsWith("linear:")
      ? [queue.slice("linear:".length).toUpperCase()]
      : [],
  );
}

/** Deduplicated `hubNotServed` recorder for one repository's Linear queue session. */
function trackerNotServed() {
  const notes: HubNotServed[] = [];
  const seen = new Set<string>();
  return {
    record(gap: Gap): void {
      const key = `${gap.code}:${gap.reason}`;
      if (seen.has(key)) return;
      seen.add(key);
      notes.push({ part: "tracker", code: gap.code, reason: gap.reason });
    },
    list: () => [...notes],
  };
}

function openLinearTracker(repo: OpenedRepo): Tracker | null {
  try {
    const tracker = trackerFor(repo);
    return tracker.adapter === "linear" ? tracker : null;
  } catch (error) {
    swallow(
      error,
      "the repository's own tracker read reports a configuration it cannot open",
    );
    return null;
  }
}

/**
 * Serve through `hub` the Linear queue of each opened repository the hub
 * may serve, before the tick gathers its queues: its tracker is replaced
 * by one that reads the queue from the hub's copy (`linearHub`).
 * Returns any `hubNotServed` readers keyed by repository path.
 */
export async function serveLinearQueues(
  hub: Pick<HubTick, "read">,
  opened: readonly OpenedRepo[],
  context: TickContext,
  kept: PickupReads = pickupReads,
  bound?: TickBound,
): Promise<Map<string, () => HubNotServed[]>> {
  const sessions = new Map<string, () => HubNotServed[]>();
  const teams = scopeTeams(context.options?.machine);
  if (teams.length === 0) return sessions;
  const activeBound = bound ?? tickBound(context);
  const linear = linearHub(hub, {
    teams,
    kept,
    bound: facetBound(activeBound?.deadline),
    ...(activeBound === undefined ? {} : { tickBound: activeBound }),
  });
  for (const repo of opened) {
    if (!readsQueue(repo, context)) continue;
    const tracker = openLinearTracker(repo);
    if (tracker === null) continue;
    const notes = trackerNotServed();
    const served = await linear.serve(tracker, notes.record);
    if (served !== null) repo.tracker = served;
    if (
      repo.repo?.path !== undefined &&
      (served !== null || notes.list().length > 0)
    )
      sessions.set(repo.repo.path, notes.list);
  }
  return sessions;
}
