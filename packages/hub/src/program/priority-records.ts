// Scope: which priorities record governs each repository, and where one issue
// stands under it. The rules of a record are the ones every Jig tool checks it
// with. A record that is missing or broken governs nothing and is named, so the
// issues it would order keep the tracker's order.
import {
  isOwnReferenceProblem,
  parsePrioritiesRecord,
  type PrioritiesRecord,
  referenceProblems,
  refKey,
  resolvedSelectors,
  validatePrioritiesRecord,
} from "../../../../plugin/shared/priorities/record.ts";
import { parseLaneWeights } from "../../../../plugin/shared/priorities/weights.ts";
import { carriedLabel } from "../../../../plugin/shared/pr-labels/projection.ts";
import { load } from "../../../../plugin/shared/yaml.ts";
import {
  DEFAULT_WEIGHTS,
  isWeightedLane,
  laneShares,
  type ObjectiveSpec,
  objectiveShares,
  type UnallocatedPolicy,
  WEIGHTED_LANES,
  type WeightedLane,
  type WorkItemState,
} from "../core/eligibility/index.ts";
import type { PrioritiesFile } from "../intake/index.ts";
import type { OwnerPriorities, PriorityFacts } from "../storage/index.ts";
import { parseStoredJson } from "../storage/records.ts";
import { object } from "../server/wire.ts";
import { InvalidCommand } from "./administration-input.ts";

type Selectors = ReturnType<typeof resolvedSelectors>;

/** An objective of a record in force. Its `id` is unique over all records. */
export interface PlacedObjective extends ObjectiveSpec {
  readonly name: string;
  readonly index: number;
  readonly selectors: Selectors;
}

export interface GoverningRecord
  extends Pick<PrioritiesRecord, "level" | "scope" | "revision"> {
  readonly objectives: readonly PlacedObjective[];
}

/** What of one repository's work starts only on a command. */
export interface RepositoryHold {
  readonly unallocated: UnallocatedPolicy;
  /** Bugs in no objective that are not urgent nor an assigned High one. */
  readonly otherBugs: boolean;
}

export interface OwnerWeights {
  readonly lanes: Readonly<Record<WeightedLane, number | null>>;
  /** The repositories where an objective keeps its own Medium and Low bugs. */
  readonly objectiveBugs: readonly string[];
  /** By repository, in lower case. */
  readonly holds: Readonly<Record<string, RepositoryHold>>;
}

export interface PriorityRecords extends OwnerWeights {
  readonly governing: ReadonlyMap<string, GoverningRecord>;
  /** What of the records does not count now, and why. */
  readonly problems: readonly string[];
}

const DEFAULTS: OwnerWeights = {
  lanes: DEFAULT_WEIGHTS,
  objectiveBugs: [],
  holds: {},
};

const PRIORITY_NAMES = ["urgent", "high", "medium", "low"];

const names = (value: unknown) =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((name) => typeof name === "string" && name)
    ? (value as string[])
    : undefined;

/** A repository's `unallocated` as an earlier dispatcher read it: `start`,
 * `hold`, or labels and a lowest priority. Issue types are not read here. */
function unallocatedOf(value: unknown, repo: string): UnallocatedPolicy {
  if (value === undefined) return "start";
  if (value === "start" || value === "hold") return value;
  // Anything but a mapping has a key that no filter knows.
  const { labels, priority, ...rest } = object(value) ?? { other: true };
  const level = PRIORITY_NAMES.indexOf(String(priority)) + 1;
  const listed = names(labels);
  const filter = {
    ...(listed ? { labels: listed } : {}),
    ...(level ? { priority: level } : {}),
  };
  const given = [labels, priority].filter((field) => field !== undefined);
  const size = Object.keys(filter).length;
  if (Object.keys(rest).length || !size || size !== given.length)
    throw new InvalidCommand(
      `the weights: repositories.${repo}.unallocated is start, hold, or labels and a priority (the Hub reads no issue types)`,
    );
  return filter;
}

/** The record that an owner hands over, checked as its own tools check it. */
export function individualRecord(text: string): PrioritiesRecord {
  const parsed = parsePrioritiesRecord(text, "the record");
  if (!parsed.ok) throw new InvalidCommand(parsed.failure.reason);
  const record = parsed.value;
  if (record.level !== "individual")
    throw new InvalidCommand(
      `the record's level is ${record.level}, not individual`,
    );
  const own = referenceProblems([record]).filter((problem) =>
    isOwnReferenceProblem(problem, record),
  );
  if (own.length)
    throw new InvalidCommand(own.map(({ text: why }) => why).join("; "));
  return record;
}

/** The weights an owner hands over, and the settings in them that only an
 * earlier dispatcher knew. */
export function ownerWeights(
  text: string,
): OwnerWeights & { readonly unused: readonly string[] } {
  const { weights, problems } = parseLaneWeights(text, "the weights");
  if (problems.length) throw new InvalidCommand(problems.join("; "));
  const values = object(load(text)) ?? {};
  const repositories = object(values.repositories ?? {});
  if (!repositories)
    throw new InvalidCommand("the weights: `repositories` is not a mapping");
  const unused = values.accounts === undefined ? [] : ["accounts"];
  const objectiveBugs: string[] = [];
  const holds: Record<string, RepositoryHold> = {};
  for (const [repo, value] of Object.entries(repositories)) {
    const {
      objective_bugs: bugs = false,
      hold_bug_other: otherBugs = false,
      unallocated: raw,
      ...rest
    } = object(value) ?? {};
    if (
      !object(value) ||
      typeof bugs !== "boolean" ||
      typeof otherBugs !== "boolean"
    )
      throw new InvalidCommand(
        `the weights: repositories.${repo} is not a mapping with a true or false objective_bugs and hold_bug_other`,
      );
    if (bugs) objectiveBugs.push(repo.toLowerCase());
    const unallocated = unallocatedOf(raw, repo);
    if (unallocated !== "start" || otherBugs)
      holds[repo.toLowerCase()] = { unallocated, otherBugs };
    unused.push(
      ...Object.keys(rest).map((key) => `repositories.${repo}.${key}`),
    );
  }
  return { lanes: weights, objectiveBugs, holds, unused };
}

/** The lane shares that stored weights gave. */
export const sharesUnder = (text: string | null) =>
  laneShares((storedWeights(text) ?? DEFAULTS).lanes);

function storedWeights(text: string | null): OwnerWeights | undefined {
  if (text === null) return DEFAULTS;
  const value = object(parseStoredJson(text));
  const lanes = object(value?.lanes);
  const bugs = value?.objectiveBugs;
  const holds = object(value?.holds ?? {});
  return lanes &&
    Object.keys(lanes).every(isWeightedLane) &&
    Array.isArray(bugs) &&
    holds
    ? {
        lanes: { ...DEFAULT_WEIGHTS, ...(lanes as OwnerWeights["lanes"]) },
        objectiveBugs: bugs.filter((repo) => typeof repo === "string"),
        holds: holds as OwnerWeights["holds"],
      }
    : undefined;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A repository's own record, or why it does not count. */
function repositoryRecord(
  repo: string,
  file: PrioritiesFile | undefined,
): PrioritiesRecord | string | undefined {
  if (!file) return `${repo}: its priorities record was not read yet`;
  if (file.kind === "missing") return undefined;
  if (file.kind === "unread") return `${repo}: ${file.why}`;
  const parsed = parsePrioritiesRecord(file.text, `${repo}: its record`);
  if (!parsed.ok) return parsed.failure.reason;
  const { level, scope } = parsed.value;
  return level === "repository" && same(scope, repo)
    ? parsed.value
    : `${repo}: its record is for ${level} ${scope}, not for this repository`;
}

/** The record with each objective's references resolved to what they select. */
function placed(
  record: PrioritiesRecord,
  records: readonly PrioritiesRecord[],
): GoverningRecord {
  const { level, scope, revision } = record;
  return {
    level,
    scope,
    revision,
    objectives: record.objectives.map((objective, index) => ({
      id: refKey(level, scope, objective.id),
      name: objective.id,
      lane: objective.class,
      ...(objective.share === undefined ? {} : { share: objective.share }),
      index,
      selectors: resolvedSelectors(objective, records),
    })),
  };
}

function ownerRecord(owner: OwnerPriorities | undefined) {
  if (!owner) return undefined;
  const value = parseStoredJson(owner.record);
  const problems = validatePrioritiesRecord(value);
  return problems.length
    ? `the individual record: ${problems.join("; ")}`
    : (value as PrioritiesRecord);
}

/** Each repository without a record of its own, and what orders it then. */
function missingRecords(
  files: ReadonlyMap<string, PrioritiesFile | undefined>,
  governing: ReadonlyMap<string, GoverningRecord>,
): string[] {
  return [...files].flatMap(([repo, file]) =>
    file?.kind === "missing"
      ? [
          `${repo}: it has no priorities record, so ${
            governing.get(repo)?.level === "individual"
              ? "only the individual record places its issues"
              : "none of its issues is in an objective"
          }`,
        ]
      : [],
  );
}

/** Put the owner's setting on top of the repositories' records. The individual
 * record governs each repository that it names, by a selector or a reference.
 * Every other repository keeps its own. */
export function priorityRecords(
  owner: OwnerPriorities | undefined,
  files: ReadonlyMap<string, PrioritiesFile | undefined>,
): PriorityRecords {
  const problems: string[] = [];
  const usable = <T>(read: T | string | undefined): T | undefined => {
    if (typeof read !== "string") return read;
    problems.push(read);
    return undefined;
  };
  const individual = usable(ownerRecord(owner));
  const weights = storedWeights(owner?.weights ?? null);
  if (!weights)
    problems.push("the stored weights cannot be read; the defaults count");
  const own = new Map(
    [...files].map(([repo, file]) => [
      repo,
      usable(repositoryRecord(repo, file)),
    ]),
  );
  const records = [individual, ...own.values()].flatMap((r) => r ?? []);
  problems.push(...referenceProblems(records).map(({ text }) => text));
  const personal = individual && placed(individual, records);
  const names = (repo: string) =>
    individual?.objectives.some(
      ({ refs = [] }, index) =>
        refs.some((r) => r.level === "repository" && same(r.scope, repo)) ||
        personal?.objectives[index]?.selectors.some((s) => same(s.scope, repo)),
    );
  const governing = new Map<string, GoverningRecord>();
  for (const [repo, record] of own) {
    const chosen = names(repo) ? personal : record && placed(record, records);
    if (chosen?.objectives.length) governing.set(repo, chosen);
  }
  problems.push(...missingRecords(files, governing));
  return { ...(weights ?? DEFAULTS), governing, problems };
}

/** The objectives of all records in force, for the order over all repositories.
 * Each record that has objectives in a lane gets an equal part of that lane. */
export function allObjectives({
  governing,
}: Pick<PriorityRecords, "governing">): ObjectiveSpec[] {
  const records = [...new Set(governing.values())];
  return WEIGHTED_LANES.flatMap((lane) => {
    const own = records
      .map(({ objectives }) => objectives.filter((o) => o.lane === lane))
      .filter(({ length }) => length > 0);
    return own.flatMap((objectives) => {
      const parts = objectiveShares(objectives);
      return objectives.map(({ id, lane }) => ({
        id,
        lane,
        share: (parts.get(id) ?? 0) / own.length,
      }));
    });
  });
}

type Found = { readonly depth: number; readonly at: number };

const nearer = (a: Found | undefined, b: Found) =>
  a && a.depth <= b.depth ? a : b;

/** Where the issue sits in an objective: the declared place of the nearest key
 * among itself and its parents, else of the first label that one of them has.
 * Labels compare without case, keys exactly. */
function placeIn(
  selectors: Selectors,
  repo: string,
  { key, labels, above }: PriorityFacts,
): number | undefined {
  const chain = [{ key, labels }, ...above];
  // Each key and label has its place in the declared order.
  const declared = selectors
    .flatMap(({ scope, keys = [], labels: wanted = [] }) => [
      ...keys.map((name) => ({ scope, name, label: false })),
      ...wanted.map((name) => ({ scope, name, label: true })),
    ])
    .map((entry, at) => ({
      ...entry,
      at,
      depth: chain.findIndex((issue) =>
        entry.label
          ? carriedLabel(issue.labels, entry.name) !== undefined
          : issue.key === entry.name,
      ),
    }))
    .filter(({ scope, depth }) => depth >= 0 && same(scope, repo));
  const named = declared
    .filter(({ label }) => !label)
    .reduce<Found | undefined>((best, found) => nearer(best, found), undefined);
  return (named ?? declared[0])?.at;
}

export type Place = Pick<
  WorkItemState,
  "objectiveId" | "objectiveIndex" | "epicPosition"
> & { readonly lane: NonNullable<WorkItemState["lane"]> };

/** The lane and the objective of one issue. Urgent work and an assigned High
 * bug go ahead of every objective. */
export function placeOf(
  facts: PriorityFacts,
  repo: string,
  { governing, objectiveBugs }: PriorityRecords,
): Place {
  const { priority, assigned, labels } = facts;
  if (priority === 1) return { lane: "urgent" };
  const bug = assigned && labels.some((label) => same(label, "bug"));
  if (bug && priority === 2) return { lane: "bug-high" };
  if (bug && !objectiveBugs.includes(repo)) return { lane: "bug-other" };
  for (const { id, lane, index, selectors } of governing.get(repo)
    ?.objectives ?? []) {
    const at = placeIn(selectors, repo, facts);
    if (at !== undefined)
      return {
        lane,
        objectiveId: id,
        objectiveIndex: index,
        epicPosition: at,
      };
  }
  return { lane: bug ? "bug-other" : "unallocated" };
}
