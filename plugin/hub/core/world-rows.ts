/**
 * The hub's copy of each served Linear team's queue
 * ([design/control-plane.md § The world view](../../../design/control-plane.md#the-world-view-events-first-reconciled)),
 * kept so an enrolled host can read its queue from it instead of from
 * Linear:
 *
 * - **The rows inventory.** Hourly, with the sweep's Linear phase, every
 *   open issue of a served team is read in pages of `QUEUE_PAGE`, each kept
 *   with its queue row (`world-linear.ts`) at its update time. A complete
 *   inventory clears the row of every issue it did not see and records its
 *   start on the team's `rows:<team>` target, with the team's workflow
 *   states; one that passes its page cap or whose page fails records
 *   nothing, so the copy reads as not confirmed.
 * - **Rows follow their issues.** An issue delivery marks its issue to be
 *   read, and the read takes its row too. When an issue's row, key or place
 *   changes, the rows that name it (a related issue, a parent), by its key
 *   before or after, and its parent's row before and after are marked to be
 *   read, since each carries part of it (`markDependents`,
 *   `world-read-write.ts`); a change more than `DEPENDENTS_MARKED` rows
 *   carry marks none and leaves its teams' queues behind until the next
 *   rows inventory. Linear documents no webhook for a relation added or
 *   removed, so such a change waits for that inventory too.
 * - **The teams the application sees,** hourly, kept on `linear-teams`:
 *   their ids, null when a page cap or a failure means they are not known
 *   whole.
 * - **A host's read** of a queue (`queueRowsAnswer`) is answered from the
 *   copy: the rows of the team assigned to one of the host's users in one
 *   of its states, newest first, with what lets the host judge whether they
 *   are whole and current.
 */
import { inQueueOrder } from "../../shared/linear-queue-selection.ts";
import { ok, type Outcome } from "../../shared/outcome.ts";
import {
  type OutboundFailure,
  outboundFailure,
} from "../../shared/outbound/failure.ts";
import { MAX_HOST_BODY_BYTES } from "./host-read-size.ts";
import type { JsonValue } from "./operations.ts";
import { DIRECTORY_PARTITION } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import type { UnitContext } from "./unit.ts";
import { record } from "./world-facts.ts";
import { keepPage, type PageResult, stepInventory } from "./world-inventory.ts";
import {
  clearUnseenRows,
  LINEAR_TEAMS_TARGET,
  readEmbeddedIssues,
  ROWS_STALE,
  readQueueRows,
  readUnapplied,
  readWorldTargets,
  rowsTarget,
  type TargetWrite,
  writeWorld,
} from "./world-operations.ts";
import type { WorldReader } from "./world-reader.ts";
import { drift, type WorldJobPorts } from "./world-refresh.ts";

/** Keep what a read found that no delivery could have brought: no drift. */
async function keepOwn(
  ports: WorldJobPorts,
  context: UnitContext,
  write: TargetWrite,
  at: number,
): Promise<Outcome<void>> {
  const saved = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    writeWorld,
    {
      writes: [write],
      read: { at, swept: true },
      now: ports.clock.now(),
      applied: [],
    },
  );
  return saved.ok ? ok(undefined) : saved;
}

/** The most pages one rows inventory reads: 1,000 open issues a team. */
const ROWS_PAGE_LIMIT = 40;

/** The most rows one answer carries; a selection with more is answered as capped. */
export const QUEUE_ROWS_CAP = 250;

/**
 * The most UTF-8 bytes an answer's rows hold, leaving room for the host read's
 * JSON envelope within `MAX_HOST_BODY_BYTES` so a non-capped answer never
 * overflows the response packer; more is answered as capped.
 */
const ANSWER_BYTES = MAX_HOST_BODY_BYTES - 16 * 1024;
const utf8Encoder = new TextEncoder();

/** The most issue keys one `readEmbeddedIssues` call weighs. */
const EMBEDDED_BATCH = 500;

const tooMany = (reason: string) => ({
  ok: false as const,
  failure: outboundFailure("too-costly", reason),
});

/**
 * Read one page of team `team`'s rows inventory under its checkpoint;
 * done once a complete inventory finished since `completedSince`.
 */
export function stepRowsInventory(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  team: string,
  completedSince: number,
): Promise<PageResult> {
  return stepInventory(
    ports,
    context,
    rowsTarget(team),
    completedSince,
    async (progress) => {
      const at = ports.clock.now();
      const page = await reader.rows(context, team, progress.cursor);
      if (!page.ok) return page;
      const kept = await keepPage(
        ports,
        context,
        progress,
        page.value,
        at,
        ROWS_PAGE_LIMIT - 1,
        tooMany(
          "the Linear rows inventory repeated a page or passed its page cap",
        ),
      );
      if (!kept.ok || kept.value !== null) return kept;
      const finished = await finishRows(
        ports,
        reader,
        context,
        team,
        progress.startedAt,
      );
      return finished.ok ? ok(null) : finished;
    },
  );
}

/** Clear the rows the inventory did not see, then record it complete with the team's states. */
async function finishRows(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  team: string,
  startedAt: number,
) {
  const states = await reader.states(context, team);
  if (!states.ok) return states;
  const cleared = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    clearUnseenRows,
    { scope: team, before: startedAt, now: ports.clock.now() },
  );
  if (!cleared.ok) return cleared;
  drift(ports, context, DIRECTORY_PARTITION, cleared.value.cleared.length);
  return keepOwn(
    ports,
    context,
    {
      target: rowsTarget(team),
      kind: "linear",
      placement: { scope: team, departed: false, version: startedAt },
      facts: [{ fact: "states", value: states.value, version: startedAt }],
    },
    startedAt,
  );
}

/** Read the teams the hub's application sees and keep them, null when the read fails. */
export async function refreshLinearTeams(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
): Promise<
  Outcome<void> | { readonly ok: false; readonly failure: OutboundFailure }
> {
  const at = ports.clock.now();
  const teams = await reader.teams(context);
  const kept = await keepOwn(
    ports,
    context,
    {
      target: LINEAR_TEAMS_TARGET,
      kind: "linear",
      facts: [
        { fact: "teams", value: teams.ok ? teams.value : null, version: at },
      ],
    },
    at,
  );
  if (!kept.ok) return kept;
  return teams.ok ? ok(undefined) : teams;
}

/** The other issue each node of a row's relation connection `field` names, by its key. */
function relatedKeys(
  row: Record<string, unknown> | null,
  field: "relations" | "inverseRelations",
): unknown[] {
  const other = field === "relations" ? "relatedIssue" : "issue";
  const nodes = record(row?.[field])?.nodes;
  return Array.isArray(nodes)
    ? nodes.map((node) => record(record(node)?.[other])?.identifier)
    : [];
}

/** The keys a row carries part of: its related issues, its parent and its parent's parent. */
function embeddedKeys(row: JsonValue): string[] {
  const value = record(row);
  const parent = record(value?.parent);
  const childKeys = (issue: Record<string, unknown> | null) =>
    ["children", "allChildren"].flatMap((field) => {
      const nodes = record(issue?.[field])?.nodes;
      return Array.isArray(nodes)
        ? nodes.map((node) => record(node)?.identifier)
        : [];
    });
  return [
    ...relatedKeys(value, "relations"),
    ...relatedKeys(value, "inverseRelations"),
    parent?.identifier,
    record(parent?.parent)?.identifier,
    ...childKeys(value),
    ...childKeys(parent),
  ].filter((key): key is string => typeof key === "string");
}

/** What a host's `queue-rows` read names: the team, its users and its state names. */
export interface QueueRowsRequest {
  readonly queue: string;
  readonly assignees: readonly string[];
  readonly states: readonly string[];
}

/** One host's read of a queue as the copy answers it (`plugin/hub/README.md` says each field). */
export interface QueueRowsAnswer {
  readonly target: string;
  readonly open: true;
  readonly confirmedAt: number | null;
  readonly facts: Record<
    string,
    { readonly value: JsonValue; readonly confirmedAt: number | null }
  >;
}

/**
 * A host's read of team `queue`'s rows from the copy: the rows of the
 * selection, newest first, none when capped (more than `QUEUE_ROWS_CAP`, a
 * row kept as a too-large stand-in, or more than `ANSWER_BYTES`); `confirmedAt`, the
 * start of the last complete rows inventory; and what says whether they are
 * whole and current: `capped`, `behind` (an issue of the team, or one a
 * selected row carries part of, is owed a read or holds a newer delivery,
 * or a delivery waits to be applied), `closedStates`, the selected state
 * names the team has as finished ones, which the copy does not hold (null
 * when the team's states are not known), and `foreign`, whether a selected
 * row carries an issue of a team outside `visible`, the served teams of the
 * host's approved scope. A foreign answer carries no rows: no content of a
 * team outside the host's scope leaves the hub, and the host reads that
 * queue on Linear itself.
 */
function rowsAnswer(
  team: string,
  confirmedAt: number | null,
  fields: {
    rows: JsonValue[];
    capped: boolean;
    behind: boolean;
    closedStates: string[] | null;
    foreign: boolean;
  },
): QueueRowsAnswer {
  const fact = (value: JsonValue) => ({ value, confirmedAt });
  return {
    target: team,
    open: true,
    confirmedAt,
    facts: {
      rows: fact(fields.rows),
      capped: fact(fields.capped),
      behind: fact(fields.behind),
      closedStates: fact(fields.closedStates),
      foreign: fact(fields.foreign),
    },
  };
}

function closedStatesOf(
  states: Record<string, unknown> | null,
  selected: readonly string[],
): string[] | null {
  if (states === null) return null;
  if (selected.some((name) => typeof states[name] !== "string")) return null;
  return selected.filter((name) => {
    const type = states[name];
    return typeof type === "string" && !OPEN_TYPES.has(type);
  });
}

function hasForeign(
  rows: readonly JsonValue[],
  visible: readonly string[],
): boolean {
  return rows.some((row) =>
    embeddedKeys(row).some(
      (key) =>
        !visible.includes(key.slice(0, key.lastIndexOf("-")).toUpperCase()),
    ),
  );
}

function rowsCapped(rows: readonly JsonValue[]): boolean {
  if (rows.length > QUEUE_ROWS_CAP) return true;
  return (
    rows.some((row) => record(row)?.tooLarge === true) ||
    utf8Encoder.encode(JSON.stringify(rows)).byteLength > ANSWER_BYTES
  );
}

export async function queueRowsAnswer(
  ports: Pick<HubPorts, "storage">,
  context: UnitContext,
  request: QueueRowsRequest,
  visible: readonly string[],
): Promise<Outcome<QueueRowsAnswer>> {
  const team = rowsTarget(request.queue);
  if (!visible.includes(request.queue))
    return ok(
      rowsAnswer(team, null, {
        rows: [],
        capped: false,
        behind: true,
        closedStates: null,
        foreign: true,
      }),
    );
  const held = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    readWorldTargets,
    { targets: [team] },
  );
  if (!held.ok) return held;
  const read = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    readQueueRows,
    {
      scope: request.queue,
      assignees: request.assignees,
      states: request.states,
      limit: QUEUE_ROWS_CAP,
    },
  );
  if (!read.ok) return read;
  const waiting = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    readUnapplied,
    { limit: 1 },
  );
  if (!waiting.ok) return waiting;
  const confirmedAt = held.value[0]?.confirmedAt ?? null;
  const rows = inQueueOrder(read.value.rows);
  const closedStates = closedStatesOf(
    record(held.value[0]?.facts.states?.value),
    request.states,
  );
  const foreign = hasForeign(rows, visible);
  const named = foreign ? ok(true) : await namedBehind(ports, context, rows);
  if (!named.ok) return named;
  const stale = held.value[0]?.facts[ROWS_STALE]?.value;
  const behind =
    read.value.behind ||
    waiting.value.length > 0 ||
    named.value ||
    (typeof stale === "number" && stale >= (confirmedAt ?? 0));
  const capped = rowsCapped(rows);
  return ok(
    rowsAnswer(team, confirmedAt, {
      rows: foreign || capped ? [] : rows,
      capped,
      behind,
      closedStates,
      foreign,
    }),
  );
}

/**
 * Whether an issue `rows` name (a related issue, a parent, its parent) is
 * not as the rows show it: not held under that key (gone, moved out of the
 * served teams, or known by another key since), or owed a read, or holding
 * a delivery newer than its own row.
 */
async function namedBehind(
  ports: Pick<HubPorts, "storage">,
  context: UnitContext,
  rows: readonly JsonValue[],
): Promise<Outcome<boolean>> {
  const keys = [...new Set(rows.flatMap(embeddedKeys))];
  for (let at = 0; at < keys.length; at += EMBEDDED_BATCH) {
    const batch = keys.slice(at, at + EMBEDDED_BATCH);
    const read = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      readEmbeddedIssues,
      { keys: batch },
    );
    if (!read.ok) return read;
    const held = new Set(read.value.held);
    if (read.value.owed.length > 0 || batch.some((key) => !held.has(key)))
      return ok(true);
  }
  return ok(false);
}

/** The categories of a state an open issue is in. */
const OPEN_TYPES: ReadonlySet<string> = new Set([
  "triage",
  "backlog",
  "unstarted",
  "started",
]);

/**
 * A host's read of the teams the hub's application sees: their ids (null
 * when not known whole) and `served`, the teams of `queues` the hub serves,
 * confirmed when the last read of them was.
 */
export async function teamsAnswer(
  ports: Pick<HubPorts, "storage">,
  context: UnitContext,
  served: readonly string[],
): Promise<Outcome<QueueRowsAnswer>> {
  const held = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    readWorldTargets,
    { targets: [LINEAR_TEAMS_TARGET] },
  );
  if (!held.ok) return held;
  const confirmedAt = held.value[0]?.confirmedAt ?? null;
  const teams =
    served.length === 0 ? null : (held.value[0]?.facts.teams?.value ?? null);
  return ok({
    target: LINEAR_TEAMS_TARGET,
    open: true,
    confirmedAt,
    facts: {
      teams: { value: teams, confirmedAt },
      served: { value: [...served], confirmedAt },
    },
  });
}
