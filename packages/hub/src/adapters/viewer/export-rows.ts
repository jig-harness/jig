// Scope: the rows of an export. A row takes the listed fields of what the
// viewer's own page is built from, and nothing else. What an attempt says of
// the machine it ran on is only for whoever sees that machine there.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import {
  EXPORT_FIELDS,
  type ExportCollection,
  type ExportFields,
  type ExportRow,
  type LeftOut,
} from "@jig/protocol/hub-export";
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { fleetScopeOn, hostsOn, showsUsage } from "../../core/viewer/access.ts";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import {
  type AttemptRecord,
  isDamagedRow,
  type StoredAttempt,
} from "../../storage/measurement/attempt-records.ts";

/** The listed fields of a value. An object where only a value is listed is
 * left out, so nothing comes along inside it. */
function listed(value: unknown, fields: true | ExportFields): unknown {
  if (Array.isArray(value))
    return value.flatMap((one: unknown) => {
      const kept = Array.isArray(one) ? undefined : listed(one, fields);
      return kept === undefined ? [] : [kept];
    });
  if (!isRecord(value)) return value;
  if (fields === true) return undefined;
  return Object.fromEntries(
    Object.entries(fields).flatMap(([field, nested]) => {
      const kept = Object.hasOwn(value, field)
        ? listed(value[field], nested)
        : undefined;
      return kept === undefined ? [] : [[field, kept]];
    }),
  );
}

export const exportRow = (
  collection: ExportCollection,
  value: object,
): ExportRow => ({
  collection,
  row: listed(value, EXPORT_FIELDS[collection]) as ExportRow["row"],
});

/** The four collections of a work item. */
export const ITEM_COLLECTIONS = [
  "work",
  "attempts",
  "results",
  "usage",
] as const satisfies readonly ExportCollection[];

const PLACES: readonly ExportCollection[] = ITEM_COLLECTIONS;

/** What an attempt says of its machine. A runner of it has a name only for
 * people who see every machine. */
const machineOf = (
  { run, hostId, startedAtMs, endedAtMs }: AttemptRecord,
  fleetScope: ReturnType<typeof fleetScopeOn>,
) => ({
  hostId,
  stage: run.kind,
  runner: fleetScope === "all" ? run.applied.runner : undefined,
  model: run.applied.model,
  startedAtMs,
  endedAtMs,
});

const useOf = (
  { streams, streamsCoverage, cost }: AttemptRecord["run"],
  seesHost: boolean,
) => ({
  streams: (streams ?? []).map(({ provider, model, ...tokens }) => ({
    ...(seesHost ? { provider, model } : {}),
    ...tokens,
  })),
  coverage: streamsCoverage ?? undefined,
  confirmedCost: cost.confirmed ?? undefined,
});

/** A field that has no value is in no row. */
function attemptRows(
  { workId, repoId }: ViewerRowUpdate,
  record: AttemptRecord,
  access: ViewerAccess,
): readonly ExportRow[] {
  const { run, hostId, terminal } = record;
  const { attempt } = run;
  const own = { workId, repoId, attempt };
  const seesHostIn = (repo: string) => hostsOn(access, repo).includes(hostId);
  const seesHost = seesHostIn(repoId);
  // The page names a pull request of another repository only to whoever sees
  // the machine there too.
  const pull = run.pull && seesHostIn(run.pull.repo) ? run.pull : undefined;
  return [
    exportRow("attempts", {
      ...own,
      isOpen: terminal === null,
      ...(seesHost ? machineOf(record, fleetScopeOn(access, repoId)) : {}),
    }),
    // What came of an attempt is a detail of its machine, as in Work.
    ...(seesHost && terminal !== null
      ? [
          exportRow("results", {
            ...own,
            outcome: terminal,
            pullRepoId: pull?.repo,
            pullNumber: pull?.number,
            mergeSha: pull && run.merge?.mergeSha,
          }),
        ]
      : []),
    // Why a count is missing would tell of a repository that is not shown.
    // Without the right to read health there is no row, so nothing reads as 0.
    ...(showsUsage(access, repoId) && (run.streams || run.cost.confirmed)
      ? [exportRow("usage", { ...own, ...useOf(run, seesHost) })]
      : []),
  ];
}

/** One thing that goes into an export, at its place in its work item. A place
 * stays the same while attempts are added, so a page can go on inside an item. */
export interface Entry {
  readonly place: number;
  readonly sent: { readonly row: ExportRow } | { readonly leftOut: LeftOut };
}

/** Where the attempts of an item begin, or are said to be left out. */
const ATTEMPTS = 1;
const placeOf = (attempt: number) => attempt * ITEM_COLLECTIONS.length;

/** What an item has after this place, in its order. Each step reads at most one
 * attempt, so that others can work between two steps. A damaged row is left out
 * by its name, and it ends the item for this page. */
export function* itemEntries(
  item: ViewerRowUpdate,
  attemptsOf: ((workId: string) => readonly StoredAttempt[]) | undefined,
  collections: readonly ExportCollection[],
  access: ViewerAccess,
  after: number,
  isDamaged = false,
): Generator<readonly Entry[]> {
  const { workId } = item;
  if (after < 0 && collections.includes("work"))
    yield [
      {
        place: 0,
        sent: isDamaged
          ? { leftOut: { workId, collection: "work" } }
          : { row: exportRow("work", item) },
      },
    ];
  if (!attemptsOf || after === ATTEMPTS) return;
  let place = ATTEMPTS;
  let attempt: number | undefined;
  try {
    const attempts = attemptsOf(workId);
    yield [];
    for (const one of attempts) {
      ({ attempt } = one);
      place = placeOf(attempt);
      // The last place of an attempt, or the one that says it is left out.
      if (after === place || after >= place + ITEM_COLLECTIONS.length - 1)
        continue;
      yield attemptRows(item, one.read(), access)
        .map((row) => ({
          place: placeOf(one.attempt) + PLACES.indexOf(row.collection),
          sent: { row },
        }))
        .filter(
          (entry) =>
            entry.place > after &&
            collections.includes(entry.sent.row.collection),
        );
    }
  } catch (error) {
    if (!isDamagedRow(error)) throw error;
    const leftOut = { workId, ...(attempt === undefined ? {} : { attempt }) };
    yield [{ place, sent: { leftOut } }];
  }
}
